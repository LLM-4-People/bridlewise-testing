import { parseArgs } from "node:util";

import { findingsForSpans, writingMatcher, WRITING_GUIDANCE, type WritingPolicy, type WritingRule, type WritingSpan } from "../../../shared/writing/policy.ts";
import { pendingCommitParents, requiredRepositoryToplevel } from "../../src/git/repository-ownership.ts";
import { commitTreeReader, resolveRevision, type GitRepository } from "../../src/git/tree-reader.ts";
import { configuredGitRepository } from "../../src/git/worktree-port.ts";
import { InputError } from "../../src/kernel/errors.ts";
import { ROOT_POLICY } from "../../src/kernel/root-policy.ts";
import { bootstrapProcess, isEntryPoint } from "../../src/runtime/cli-debug.ts";
import { changedFiles, type ChangedFile } from "./added-content.ts";
import { isSourceDirectoryReadme } from "./slice-projection-paths.ts";
import { isOtherWritingPath, otherWritingSpans } from "./writing-other.ts";

export type WritingFinding = Readonly<{path: string; line: number; rule: WritingRule | "writing_source_unreadable"}>;
type Extract = (path: string, source: string) => readonly WritingSpan[] | Promise<readonly WritingSpan[]>;
type Format = "code" | "data" | "markup" | "other";

const sourceExcerpts = new Set<string>(ROOT_POLICY.verification.addedContent.notTypeScriptExemptions);

function formatOf(path: string): Format | undefined {
  if (/(?:^|\/)(?:node_modules|vendor|third_party)\//u.test(path)) return undefined;
  if (path.startsWith("engine/traceability/sources/") && !isSourceDirectoryReadme(path)) return undefined;
  if (/(?:^|\/)(?:package-lock\.json|LICENSE(?:\.txt)?|OFL\.txt)$/iu.test(path)) return undefined;
  if (/\.(?:md|markdown|html?|svelte|css)(?:\.tmpl)?$/iu.test(path) || /\.svg$/iu.test(path) || /(?:^|\/)(?:humans|llms)\.txt$/u.test(path)) return "markup";
  if (/\.[cm]?[jt]sx?$/iu.test(path)) return sourceExcerpts.has(path) ? undefined : "code";
  // Recorded fixture data belongs to its producer. The code reader can still inspect authored comments.
  if (/(?:^|\/)(?:__fixtures__|fixtures|__snapshots__)\//u.test(path)) return undefined;
  if (/\.(?:json|ya?ml)(?:\.tmpl)?$/iu.test(path) || /(?:^|\/)CITATION\.cff$/u.test(path)) return "data";
  if (isOtherWritingPath(path)) return "other";
  return undefined;
}

const loaders: Record<Format, () => Promise<Extract>> = {
  other: async () => otherWritingSpans,
  code: async () => (await import("./writing-code.ts")).codeWritingSpans,
  data: async () => (await import("./writing-data.ts")).dataWritingSpans,
  markup: async () => (await import("./writing-markup.ts")).markupWritingSpans,
};

function reviewer(policy?: WritingPolicy) {
  const judge = writingMatcher(policy);
  const readers = new Map<Format, Extract>();
  return async (path: string, source: string, lines?: ReadonlySet<number>): Promise<WritingFinding[]> => {
    const format = formatOf(path);
    if (!format || lines?.size === 0) return [];
    const extract = readers.get(format) ?? await loaders[format]();
    readers.set(format, extract);
    let spans: readonly WritingSpan[];
    try {
      spans = await extract(path, source);
    } catch {
      // A parser message may contain source bytes. Report a stable location and rule.
      return [{path, line: 1, rule: "writing_source_unreadable"}];
    }
    return findingsForSpans(spans, judge, lines).map(finding => ({path, ...finding}));
  };
}

/** Inspect the staged or committed blob with the line numbers supplied by the diff. */
export async function writingFindings(files: readonly ChangedFile[], policy?: WritingPolicy): Promise<readonly WritingFinding[]> {
  const inspect = reviewer(policy);
  const findings: WritingFinding[] = [];
  for (const file of [...files].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0)) {
    if (!formatOf(file.path) || !file.addedLines.length || file.bytes.subarray(0, 8000).includes(0)) continue;
    findings.push(...await inspect(file.path, file.bytes.toString("utf8"), new Set(file.addedLines.map(row => row.line))));
  }
  return findings;
}

function commitAt(repository: GitRepository, ref: string): string {
  if (!ref || ref.startsWith("-") || ref.includes("..")) throw new InputError("Expected a commit reference", "writing_usage");
  const oid = resolveRevision(repository, ref);
  if (!oid) throw new InputError("The commit reference could not be resolved", "writing_usage");
  return oid;
}

/** Audit the named Git tree, including its preexisting writing. */
export async function auditWriting(root: string, ref: string, policy?: WritingPolicy) {
  const repository = configuredGitRepository({}, root);
  const commit = commitAt(repository, ref);
  const tree = commitTreeReader(repository, commit);
  const paths = tree.paths().filter(path => formatOf(path) && tree.entry(path)?.mode.startsWith("100"));
  tree.prefetch(paths);
  const inspect = reviewer(policy);
  const findings: WritingFinding[] = [];
  for (const path of paths) {
    const source = tree.text(path);
    if (source !== null && !source.includes("\0")) findings.push(...await inspect(path, source));
  }
  const counts = new Map<string, number>();
  for (const {rule} of findings) counts.set(rule, (counts.get(rule) ?? 0) + 1);
  return {
    commit,
    trackedFiles: tree.paths().length,
    selectedFiles: paths.length,
    findingsByRule: Object.fromEntries([...counts].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)),
    findings,
  };
}

async function main(): Promise<void> {
  const {values, positionals} = parseArgs({
    options: {root: {type: "string"}, staged: {type: "boolean"}, range: {type: "string"}, "writing-audit": {type: "boolean"}},
    allowPositionals: true,
  });
  const root = requiredRepositoryToplevel(values.root ?? process.cwd(), "writing_usage", "directory");
  const modes = [values.staged, values.range !== undefined, values["writing-audit"]].filter(Boolean).length;
  if (modes !== 1 || positionals.length > (values["writing-audit"] ? 1 : 0)) {
    throw new InputError("Choose --staged, --range <base>..<head> or --writing-audit [commit]", "writing_usage");
  }
  if (values["writing-audit"]) {
    // Audit output remains machine-readable even when the existing corpus contains findings.
    process.stdout.write(JSON.stringify(await auditWriting(root, positionals[0] ?? "HEAD")) + "\n");
  } else {
    let files: readonly ChangedFile[];
    if (values.range !== undefined) {
      const refs = values.range.split("..");
      if (refs.length !== 2) throw new InputError("A range needs a base and head", "writing_usage");
      const repository = configuredGitRepository({}, root);
      const [base, head] = refs.map(ref => commitAt(repository, ref));
      files = changedFiles(root, [base!], {kind: "commit", commit: head!});
    } else {
      files = changedFiles(root, pendingCommitParents(root, "inherited"), {kind: "index"});
    }
    const findings = await writingFindings(files);
    for (const {path, line, rule} of findings) {
      const guidance = rule === "writing_source_unreadable" ? "The source parser could not read this file." : WRITING_GUIDANCE[rule];
      process.stderr.write(JSON.stringify(path) + ":" + line + ": " + rule + ": " + guidance + "\n");
    }
    process.exitCode = findings.length ? 1 : 0;
  }
}

if (isEntryPoint(import.meta.url)) {
  bootstrapProcess({ role: "cli" });
  try {
    await main();
  } catch (error) {
    const usage = error instanceof InputError && error.code === "writing_usage";
    const message = usage
      ? "Use --staged, --range <base>..<head> or --writing-audit [commit] inside a Git repository."
      : "The writing checker could not read the selected Git objects or its configured dependencies.";
    process.stderr.write(message + "\n");
    process.exitCode = 2;
  }
}
