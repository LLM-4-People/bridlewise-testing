/**
 * WHAT A COMMIT ADDS (scripts/verification/added-content.ts): no host's home,
 * no raw dump over the bound, no `.ts` file that is not TypeScript — refused
 * at the hook and over a range, never echoing what it found; the declared
 * synthetic exemptions pass; main's tree passes retroactively.
 */
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";

import { changedFiles, changeProblems, decodedForms, homePathFindings, identityOf, rangeProblems, stagedChangeProblems, throwawayReading, treeFiles, type ChangedFile } from "../../scripts/verification/added-content.ts";
import { COMMIT_GUARD_PATH } from "../../scripts/verification/staged-move-loss.ts";
import { ROOT_POLICY } from "../../src/kernel/root-policy.ts";
import { directoryGitEnvironment } from "../../src/git/repository-ownership.ts";
import { configuredGitRepository } from "../../src/git/worktree-port.ts";
import { HOME_PATH_PLACEHOLDERS } from "../../src/privacy/secret-signals.ts";
import { createTempDir } from "../support/temp-dir.ts";
import { markThrowawayRepository } from "../support/throwaway-repository.ts";

const NOBODY = { home: null, accountName: null } as const;
/** A real-looking account name no placeholder list holds, and its Windows short name. */
const PERSON = "mkeller7";
const SHORT = "MKELLE~1";
/** The separators, spelled from parts so no committed line of this file has a shape it plants. */
const H = ["", "home", ""].join("/");
const POLICY = ROOT_POLICY.verification.addedContent;

function file(path: string, text: string): ChangedFile {
  const bytes = Buffer.from(text, "utf8");
  return { path, bytes, addedLines: text.split("\n").map((line, index) => ({ line: index + 1, text: line })) };
}

test("an added line naming a host's home is refused in every spelling, encoded or not, with or without a trailing separator; the declared placeholders and relative folders pass", () => {
  // Every encoded spelling is written out literally (no chained escaping): each `${PERSON}` keeps the source
  // itself free of a decodable home path.
  for (const line of [
    `see ${H}${PERSON}/project`,
    `ends at ${H}${PERSON}`,
    `"${H}${PERSON}"`,
    `file://${H}${PERSON}/x`,
    `at /Users/${PERSON}/Library`,
    `C:\\Users\\${PERSON}\\AppData`,
    `C:/Users/${PERSON}/AppData`,
    `c:\\users\\${SHORT}\\AppData`,
    `C:\\Users\\${PERSON}`,
    `%2Fhome%2F${PERSON}%2Fx`,
    `%252Fhome%252F${PERSON}`,
    `%25252Fhome%25252F${PERSON}`,
    `\\/home\\/${PERSON}\\/x`,
    `\\u002fhome\\u002f${PERSON}\\u002fx`,
    `\\x2Fhome\\x2F${PERSON}\\x2Fx`,
    `C:\\\\Users\\\\${PERSON}\\\\AppData`,
  ]) {
    assert.equal(homePathFindings(line, NOBODY).length, 1, `${line} passed`);
  }
  for (const name of HOME_PATH_PLACEHOLDERS) {
    assert.deepEqual(homePathFindings(`fixture ${H}${name}/repo, then ${H}${name}.`, NOBODY), [], `the placeholder ${name} was refused`);
  }
  for (const line of ["a word with home in it, and /homework/ too", `src${H}page.tsx`, `app/Users/list.ts`, `~${H}x`]) {
    assert.deepEqual(homePathFindings(line, NOBODY), [], `${line}: no home shape, no finding`);
  }
});

test("a text encoded deeper than the bound is refused, never judged half-decoded", () => {
  // Twenty layers of percent-encoding around one slash: each round peels exactly one.
  const deep = `%${"25".repeat(20)}2F`;
  assert.equal(decodedForms(deep), null);
  assert.deepEqual(homePathFindings(deep, NOBODY), ["text encoded more than 16 layers deep (it cannot be judged)"]);
  assert.deepEqual(decodedForms("%252F"), ["%252F", "%2F", "/"]);
});

test("at the local hook the running user's own home and account name are refused wherever they appear, an encoded separator before the name included", () => {
  const local = identityOf("alice", "/home/alice");
  assert.deepEqual(local, { home: "/home/alice", accountName: null }, "alice is a placeholder: only the bare name goes unjudged");
  const person = identityOf(PERSON, `${H}${PERSON}`);
  assert.deepEqual(homePathFindings(`cd ${H}${PERSON}/work`, person).toSorted(), ["an absolute home path [home-path]", "the running user's account name", "the running user's home directory"]);
  assert.deepEqual(homePathFindings(`signed by ${PERSON.toUpperCase()} today`, person), ["the running user's account name"]);
  assert.deepEqual(homePathFindings(`split: "2Fhome2F${PERSON}"`, person), ["the running user's account name"], "2F before the name");
  assert.deepEqual(homePathFindings(`a piece: "${PERSON}"`, person), ["the running user's account name"], "a split string's piece");
  assert.deepEqual(homePathFindings(`x${PERSON}y is no name`, person), [], "a name inside a longer word is not the name");
});

test("a placeholder-named real account keeps its home judged: exactly (case-sensitively) a placeholder skips only the bare-name check", () => {
  const runner = identityOf("runner", "/home/runner");
  assert.deepEqual(runner, { home: "/home/runner", accountName: null });
  assert.deepEqual(homePathFindings("cd /home/runner/work/x", runner), ["the running user's home directory"]);
  assert.deepEqual(homePathFindings("the runner ran", runner), []);
  assert.deepEqual(identityOf("Runner", `${H}Runner`), { home: `${H}Runner`, accountName: "Runner" }, "Runner is not the placeholder runner");
});

test("a text blob over the bound is refused, the declared vendored exemption passes, a binary is never measured as text", () => {
  const bound = POLICY.maximumTextBlobBytes;
  const big = "x".repeat(bound + 1);
  assert.deepEqual(changeProblems([file("engine/test/listing.json", big)], NOBODY), [
    `engine/test/listing.json: a text blob of ${String(bound + 1)} bytes, over the ${String(bound)}-byte bound (raw output belongs in the evidence store) (added_content_text_oversized)`,
  ]);
  assert.deepEqual(changeProblems([file(POLICY.oversizedTextExemptions[0]!, big)], NOBODY), []);
  assert.deepEqual(changeProblems([{ path: "docs/assets/x.png", bytes: Buffer.alloc(bound + 1), addedLines: [] }], NOBODY), []);
});

test("a binary blob is read whole: a home inside it is refused, NULs and UTF-16 included; a clean binary passes", () => {
  const binary = (text: string): ChangedFile => ({ path: "docs/assets/x.bin", bytes: Buffer.concat([Buffer.from([0, 1, 2, 0]), Buffer.from(text, "latin1"), Buffer.alloc(9000)]), addedLines: [] });
  const finding = ["docs/assets/x.bin: its binary content names an absolute home path [home-path] (added_content_private)"];
  assert.deepEqual(changeProblems([binary(`${H}${PERSON}/x`)], NOBODY), finding);
  assert.deepEqual(changeProblems([{ ...binary(""), bytes: Buffer.concat([Buffer.from([0, 0]), Buffer.from(`${H}${PERSON}/x`, "utf16le")]) }], NOBODY), finding);
  assert.deepEqual(changeProblems([binary("a clean binary")], NOBODY), []);
});

test("a .ts file that is not TypeScript is refused; a declaration file and the declared excerpts pass", () => {
  // The incident's shape: a test file replaced with a JSON listing.
  assert.deepEqual(changeProblems([file("engine/test/x.test.ts", "{\n  \"tests\": [\n    {\"name\": \"a\"}\n  ]\n}\n,")], NOBODY), ["engine/test/x.test.ts: is not TypeScript: it does not parse (added_content_not_typescript)"]);
  assert.deepEqual(changeProblems([file("engine/src/x.ts", "export const x: number = 1;\n")], NOBODY), []);
  assert.deepEqual(changeProblems([file("engine/src/x.d.mts", "export declare const x: number;\n")], NOBODY), [], "a declaration file is TypeScript");
  for (const path of POLICY.notTypeScriptExemptions) {
    assert.deepEqual(changeProblems([file(path, "not ( typescript")], NOBODY), [], `${path} is a declared exemption`);
  }
});

test("a refusal names file, line and kind, never what it found", () => {
  const problems = changeProblems([file("docs/notes.md", `one\nrun from ${H}${PERSON}/checkout\n`)], identityOf(PERSON, `${H}${PERSON}`));
  assert.deepEqual(problems, [
    "docs/notes.md:2: an added line names an absolute home path [home-path] (added_content_private)",
    "docs/notes.md:2: an added line names the running user's home directory (added_content_private)",
    "docs/notes.md:2: an added line names the running user's account name (added_content_private)",
  ]);
  assert.doesNotMatch(problems.join("\n"), new RegExp(PERSON, "u"), "the account name was echoed");
});

/** A scratch repository (hooks off INSIDE it only) with one committed file. */
function repository(inherited: NodeJS.ProcessEnv = process.env): Readonly<{ root: string; environment: NodeJS.ProcessEnv; git: (...args: readonly string[]) => string; write: (path: string, text: string) => void }> {
  const root = createTempDir("added-content-");
  const environment = directoryGitEnvironment(inherited);
  const git = (...args: readonly string[]): string => execFileSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args], { cwd: root, encoding: "utf8", env: environment });
  const write = (path: string, text: string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  };
  git("init", "-q", "-b", "main");
  write("docs/readme.md", "base\n");
  git("add", "--", "docs/readme.md");
  git("commit", "-q", "-m", "base");
  return { root, git, write, environment };
}


/** A transparent real-Git counter, shared by batch and merge-parent controls. */
function tracedGit(root: string, environment: NodeJS.ProcessEnv): Readonly<{calls: string; environment: NodeJS.ProcessEnv}> {
  const directory = createTempDir("added-content-git-calls-");
  const calls = join(directory, "calls");
  const wrapper = join(directory, "git");
  writeFileSync(wrapper, '#!/bin/sh\nprintf "%s\\n" "$*" >> "$BRIDLEWISE_TEST_GIT_CALLS"\nexec "$BRIDLEWISE_TEST_REAL_GIT" "$@"\n');
  chmodSync(wrapper, 0o755);
  return {calls, environment: {...environment, PATH: directory + ":" + (process.env["PATH"] ?? ""),
    BRIDLEWISE_TEST_GIT_CALLS: calls, BRIDLEWISE_TEST_REAL_GIT: configuredGitRepository({}, root).executable}};
}

test("added increment lines and following prose keep their physical lines in staged and committed ranges", () => {
  const { root, git, write, environment } = repository();
  const path = "src/counter.ts";
  write(path, "let counter = 0;\n// Existing prose.\nexport { counter };\n");
  git("add", "--", path);
  git("commit", "-q", "-m", "counter base");
  const base = git("rev-parse", "HEAD").trim();
  write(path, "let counter = 0;\n++counter;\n// Added prose follows the increment.\n// Existing prose.\nexport { counter };\n");
  git("add", "--", path);
  assert.match(git("diff", "--cached", "-U0", base, "--", path), /\n\+\+\+counter;\n/u, "the actual Git hunk contains source beginning with two plus signs");
  const script = 'import {changedFiles} from ' + JSON.stringify(new URL("../../scripts/verification/added-content.ts", import.meta.url).href) + ';process.stdout.write(JSON.stringify(changedFiles(process.argv[1],[process.argv[2]],JSON.parse(process.argv[3])).map(({path,addedLines})=>({path,addedLines}))));';
  const read = (tree: { kind: "index" } | { kind: "commit"; commit: string }): unknown => JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script, root, base, JSON.stringify(tree)], { cwd: root, encoding: "utf8", env: environment }));
  const expected = [{ path, addedLines: [
    { line: 2, text: "++counter;" },
    { line: 3, text: "// Added prose follows the increment." },
  ] }];
  const index = join(root, ".git", "index");
  const before = readFileSync(index);
  assert.deepEqual(read({ kind: "index" }), expected, "staged additions keep both exact source lines and numbers");
  assert.deepEqual(readFileSync(index), before, "reading staged additions leaves the index unchanged");
  git("commit", "-q", "-m", "increment and prose");
  const commit = git("rev-parse", "HEAD").trim();
  assert.deepEqual(read({ kind: "commit", commit }), expected, "the actual base-to-commit range keeps the same additions");
});

test("the whole committed tree is read in bounded Git batches with exact bytes and unchanged privacy findings", () => {
  const { root, git, write, environment } = repository();
  const expected = new Map<string, Buffer>([["docs/readme.md", Buffer.from("base\n")]]);
  for (let index = 0; index < 32; index += 1) {
    const path = `docs/part-${String(index)}.md`;
    const text = `part ${String(index)}\n`;
    write(path, text);
    expected.set(path, Buffer.from(text));
  }
  const binary = Buffer.concat([Buffer.from([0, 255, 254, 0x80]), Buffer.from(`${H}${PERSON}/fixture`, "utf16le")]);
  writeFileSync(join(root, "binary.bin"), binary);
  expected.set("binary.bin", binary);
  symlinkSync("docs/readme.md", join(root, "link"));
  expected.set("link", Buffer.from("docs/readme.md"));
  git("add", "--", "docs", "binary.bin", "link");
  git("commit", "-q", "-m", "whole tree fixture");
  const before = readFileSync(join(root, ".git", "index"));
  const trace = tracedGit(root, environment);
  const calls = trace.calls;
  const script = `import { treeFiles, changeProblems } from ${JSON.stringify(new URL("../../scripts/verification/added-content.ts", import.meta.url).href)};\nconst files = treeFiles(process.argv[1], "HEAD");\nprocess.stdout.write(JSON.stringify({ files: files.map(file => ({ path: file.path, bytes: file.bytes.toString("hex"), addedLines: file.addedLines })), problems: changeProblems(files, { home: null, accountName: null }) }));`;
  const answer = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script, root], {
    cwd: root, encoding: "utf8", env: trace.environment,
  })) as { files: Array<{ path: string; bytes: string; addedLines: ChangedFile["addedLines"] }>; problems: string[] };
  assert.deepEqual(answer.files.map((entry) => entry.path).toSorted(), [...expected.keys()].toSorted(), "every tracked entry remains in the scan");
  for (const entry of answer.files) {
    const bytes = expected.get(entry.path)!;
    assert.equal(entry.bytes, bytes.toString("hex"), entry.path);
    assert.deepEqual(entry.addedLines, bytes.toString("utf8").split("\n").map((text, index) => ({ line: index + 1, text })), entry.path);
  }
  assert.deepEqual(answer.problems, ["binary.bin: its binary content names an absolute home path [home-path] (added_content_private)"]);
  assert.deepEqual(readFileSync(join(root, ".git", "index")), before, "reading never refreshes or changes the index");
  const invocations = readFileSync(calls, "utf8").trim().split("\n");
  assert.equal(invocations.filter((line) => line.includes("cat-file")).length, 1, "all fixture blobs fit the existing output bound and need one batch, not one process each");
  assert.equal(invocations.filter((line) => line.includes("ls-tree")).length, 1);
  git("update-index", "--add", "--cacheinfo", `160000,${git("rev-parse", "HEAD").trim()},nested`);
  git("commit", "-q", "-m", "gitlink");
  assert.throws(() => treeFiles(root, "HEAD"), { code: "added_content_git_failed" }, "a gitlink is refused, never silently omitted from the full scan");
});

test("the whole index question keeps an inherited alternate index while the committed question reads the named tree", () => {
  const parentIndex = join(createTempDir("added-content-parent-index-"), "index");
  const sentinel = Buffer.from("the calling process owns this file");
  writeFileSync(parentIndex, sentinel);
  const { root, write, environment } = repository({ ...process.env, GIT_INDEX_FILE: parentIndex });
  const before = readFileSync(join(root, ".git", "index"));
  const alternate = join(createTempDir("added-content-alternate-index-"), "index");
  const env = { ...environment, GIT_INDEX_FILE: alternate };
  execFileSync("git", ["read-tree", "HEAD"], { cwd: root, env });
  write("docs/alternate.md", "staged only in the alternate index\n");
  execFileSync("git", ["add", "--", "docs/alternate.md"], { cwd: root, env });
  write("docs/alternate.md", "working bytes must not replace the staged blob\n");
  const alternateBefore = readFileSync(alternate);
  const script = `import { treeFiles } from ${JSON.stringify(new URL("../../scripts/verification/added-content.ts", import.meta.url).href)};\nconst view = commit => treeFiles(process.argv[1], commit).map(file => ({ path: file.path, bytes: file.bytes.toString("utf8") }));\nprocess.stdout.write(JSON.stringify({ index: view(null), committed: view("HEAD") }));`;
  const answer = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script, root], { cwd: root, encoding: "utf8", env })) as { index: Array<{ path: string; bytes: string }>; committed: Array<{ path: string; bytes: string }> };
  assert.deepEqual(answer.index, [{ path: "docs/alternate.md", bytes: "staged only in the alternate index\n" }, { path: "docs/readme.md", bytes: "base\n" }]);
  assert.deepEqual(answer.committed, [{ path: "docs/readme.md", bytes: "base\n" }]);
  assert.deepEqual(readFileSync(join(root, ".git", "index")), before);
  assert.deepEqual(readFileSync(alternate), alternateBefore);
  assert.deepEqual(readFileSync(parentIndex), sentinel, "the parent index survives fixture setup and both reads");
});

test("the range door refuses a commit that added a home path, names it without echoing it, and judges a merge only on what it adds beyond every parent", () => {
  const { root, git, write } = repository();
  const base = git("rev-parse", "HEAD").trim();
  git("checkout", "-q", "-b", "side");
  write("docs/notes.md", `ran in ${H}${PERSON}/checkout\n`);
  git("add", "--", "docs/notes.md");
  git("commit", "-q", "-m", "a note");
  const leaking = git("rev-parse", "HEAD").trim();
  git("checkout", "-q", "main");
  write("docs/other.md", "unrelated\n");
  git("add", "--", "docs/other.md");
  git("commit", "-q", "-m", "trunk moves");
  git("merge", "-q", "--no-ff", "-m", "merge side", "side");
  const refused = rangeProblems(root, `${base}..HEAD`);
  assert.deepEqual(refused.map((entry) => entry.commit), [leaking], "only the commit that added the line; the merge adds nothing beyond its parents");
  assert.deepEqual(refused[0]!.problems, ["docs/notes.md:1: an added line names an absolute home path [home-path] (added_content_private)"]);
  assert.doesNotMatch(JSON.stringify(refused), new RegExp(PERSON, "u"));
});

test("the hook's question: the staged change, judged with the running user's own identity", () => {
  const { root, git, write } = repository();
  write("docs/readme.md", "base\ncontact alice for access\n");
  git("add", "--", "docs/readme.md");
  assert.deepEqual(stagedChangeProblems(root, { home: null, accountName: "alice" }), ["docs/readme.md:2: an added line names the running user's account name (added_content_private)"]);
  assert.deepEqual(stagedChangeProblems(root, NOBODY), [], "without the local identity a name is only a name");
});

test("only a repository marked throwaway in its own .git/config may name its own root and this harness's guard; anything else of the home stays refused, and nothing is exempt by location", () => {
  const { root, git, write } = repository();
  const local = identityOf(PERSON, `${H}${PERSON}`);
  write("hook.sh", `exec node "${COMMIT_GUARD_PATH}"\npwd >> "${root}/witness.txt"\n`);
  git("add", "--", "hook.sh");
  assert.equal(throwawayReading(root), null, "an unmarked repository has no references");
  assert.ok(stagedChangeProblems(root, identityOf(PERSON, dirname(root))).length > 0, "an unmarked repository under the home names it");
  markThrowawayRepository(root);
  const reading = throwawayReading(root);
  assert.ok(reading !== null && "references" in reading);
  assert.deepEqual([...reading.references].toSorted(), [...new Set([root, realpathSync(root), COMMIT_GUARD_PATH, realpathSync(COMMIT_GUARD_PATH)])].toSorted());
  assert.deepEqual(stagedChangeProblems(root, identityOf(PERSON, dirname(root))), [], "its own root and the guard are its references");
  assert.deepEqual(homePathFindings(`cd ${H}${PERSON}/project`, { ...local, references: reading.references }).toSorted(), ["an absolute home path [home-path]", "the running user's account name", "the running user's home directory"]);
});

test("the throwaway marker is refused, typed, wherever the repository is not a throwaway one: a workspace, a candidate, a project and its worktrees, a home, a scope outside its .git", () => {
  const refusedFor = (root: string): string => {
    const reading = throwawayReading(root);
    assert.ok(reading !== null && "refusal" in reading, JSON.stringify(reading));
    assert.match(reading.refusal, /\(added_content_throwaway_marker_misplaced\)$/u);
    assert.deepEqual(stagedChangeProblems(root, NOBODY), [reading.refusal], "the hook refuses with it");
    return reading.refusal;
  };
  const agent = repository();
  markThrowawayRepository(agent.root);
  agent.git("config", "--local", ROOT_POLICY.workflow.commitIdentity.agentCheckoutKey, "true");
  assert.match(refusedFor(agent.root), /an agent's checkout/u);

  const project = repository();
  project.write("engine/scripts/commit-guard.ts", "export {};\n");
  project.git("add", "--", "engine/scripts/commit-guard.ts");
  markThrowawayRepository(project.root);
  assert.match(refusedFor(project.root), /a project/u);

  // A linked worktree of a project is that project (its index holds the guard), wherever it lies.
  const linked = join(createTempDir("added-content-linked-"), "w");
  project.git("commit", "-q", "-m", "the guard");
  project.git("worktree", "add", "-q", "-b", "w", linked);
  assert.match(refusedFor(linked), /a project/u);

  const home = repository();
  markThrowawayRepository(home.root);
  mkdirSync(join(home.root, "me"));
  const savedHome = process.env["HOME"];
  process.env["HOME"] = join(home.root, "me");
  try {
    assert.match(refusedFor(home.root), /holds the running user's home/u);
  } finally {
    process.env["HOME"] = savedHome;
  }

  const scoped = repository();
  const globalConfig = join(createTempDir("added-content-global-"), "gitconfig");
  writeFileSync(globalConfig, `[${POLICY.throwawayRepositoryKey.split(".")[0]!}]\n\t${POLICY.throwawayRepositoryKey.split(".")[1]!} = true\n`);
  const savedGlobal = process.env["GIT_CONFIG_GLOBAL"];
  process.env["GIT_CONFIG_GLOBAL"] = globalConfig;
  try {
    assert.match(refusedFor(scoped.root), /outside the repository's own \.git\/config/u);
  } finally {
    if (savedGlobal === undefined) delete process.env["GIT_CONFIG_GLOBAL"];
    else process.env["GIT_CONFIG_GLOBAL"] = savedGlobal;
  }
});

test("main's tree passes retroactively: every line of every tracked file, judged as added", () => {
  const root = join(import.meta.dirname, "..", "..", "..");
  const files = treeFiles(root, "HEAD");
  assert.ok(files.length > 1000, `the tree is judged whole (liveness): ${String(files.length)} files`);
  assert.deepEqual(changeProblems(files, NOBODY), []);
});


test("the range reference gate catches target-only deletion and judges the repaired final endpoint", () => {
  const { root, git, write } = repository();
  write("server/owner.ts", "export const owner = true;\n");
  write("client/use.ts", "/** Owner: `server/owner.ts` */\n");
  write("docs/guide.md", "Owner: `server/owner.ts`.\n");
  git("add", "--", "server", "client", "docs/guide.md");
  git("commit", "-q", "-m", "resolved references");
  const base = git("rev-parse", "HEAD").trim();
  rmSync(join(root, "server/owner.ts"));
  write("server/domain/owner.ts", "export const owner = true;\n");
  git("add", "--", "server");
  git("commit", "-q", "-m", "target only move");
  const refused = rangeProblems(root, base + "..HEAD");
  assert.equal(refused.length, 1);
  assert.equal(refused[0]!.commit, git("rev-parse", "HEAD").trim());
  assert.equal(refused[0]!.problems.length, 2);
  assert.ok(refused[0]!.problems.some((problem) => problem.startsWith("client/use.ts:1:")));
  assert.ok(refused[0]!.problems.some((problem) => problem.startsWith("docs/guide.md:1:")));
  assert.ok(refused[0]!.problems.every((problem) => problem.includes("repository_reference_")));
  assert.ok(refused[0]!.problems.every((problem) => !problem.includes("server/owner.ts")), "public refusals omit actual cited text");
  write("client/use.ts", "/** Owner: `server/domain/owner.ts` */\n");
  write("docs/guide.md", "Owner: `server/domain/owner.ts`.\n");
  git("add", "--", "client/use.ts", "docs/guide.md");
  git("commit", "-q", "-m", "repair citations");
  assert.deepEqual(rangeProblems(root, base + "..HEAD"), [], "a valid endpoint does not inherit an intermediate historical reference failure");
});

test("the staged reference gate judges its own alternate index, ignores restored working bytes, and preserves both indexes", () => {
  const { root, git, write, environment } = repository();
  write("server/owner.ts", "export const owner = true;\n");
  write("client/use.ts", "/** `server/owner.ts` */\n");
  git("add", "--", "server", "client");
  git("commit", "-q", "-m", "resolved reference");
  const ordinary = readFileSync(join(root, ".git", "index"));
  const alternate = join(createTempDir("reference-staged-index-"), "index");
  const env = { ...environment, GIT_INDEX_FILE: alternate };
  execFileSync("git", ["read-tree", "HEAD"], { cwd: root, env });
  rmSync(join(root, "server/owner.ts"));
  execFileSync("git", ["add", "--", "server/owner.ts"], { cwd: root, env });
  write("server/owner.ts", "export const owner = true;\n");
  const alternateBefore = readFileSync(alternate);
  const script = 'import {stagedChangeProblems} from ' + JSON.stringify(new URL("../../scripts/verification/added-content.ts", import.meta.url).href) + '; process.stdout.write(JSON.stringify(stagedChangeProblems(process.argv[1], {home:null,accountName:null})));';
  const problems = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script, root], { cwd: root, env, encoding: "utf8" })) as string[];
  assert.equal(problems.length, 1);
  assert.ok(problems[0]!.startsWith("client/use.ts:1:"));
  assert.match(problems[0]!, /repository_reference_/u);
  assert.doesNotMatch(problems.join("\n"), /server\/owner\.ts/u);
  assert.deepEqual(readFileSync(alternate), alternateBefore);
  assert.deepEqual(readFileSync(join(root, ".git", "index")), ordinary);
  assert.deepEqual(stagedChangeProblems(root, NOBODY), [], "the ordinary index still contains the valid owner");
});

test("a merge reference regression cannot hide in the privacy question's changed-path intersection", () => {
  const { root, git, write } = repository();
  write("server/owner.ts", "export const owner = true;\n");
  write("client/use.ts", "/** `server/owner.ts` */\n");
  git("add", "--", "server", "client");
  git("commit", "-q", "-m", "resolved reference");
  git("checkout", "-q", "-b", "side");
  rmSync(join(root, "server/owner.ts"));
  git("add", "--", "server/owner.ts");
  git("commit", "-q", "-m", "side removes target");
  git("checkout", "-q", "main");
  write("docs/trunk.md", "unrelated\n");
  git("add", "--", "docs/trunk.md");
  git("commit", "-q", "-m", "main adds note");
  git("merge", "-q", "--no-ff", "--no-commit", "side");
  const parents = [git("rev-parse", "HEAD").trim(), git("rev-parse", "MERGE_HEAD").trim()];
  assert.deepEqual(changedFiles(root, parents, {kind:"index"}), [], "the privacy question correctly sees no new content beyond both parents");
  const before = readFileSync(join(root, ".git", "index"));
  const problems = stagedChangeProblems(root, NOBODY);
  assert.equal(problems.length, 1);
  assert.ok(problems[0]!.startsWith("client/use.ts:1:"));
  assert.deepEqual(readFileSync(join(root, ".git", "index")), before);
});

test("each merge parent's real changed-path set is derived once with unchanged intersection semantics", () => {
  const { root, git, write, environment } = repository();
  git("checkout", "-q", "-b", "side");
  for (let index = 0; index < 32; index += 1) write("docs/side-" + String(index) + ".md", "side\n");
  git("add", "--", "docs");
  git("commit", "-q", "-m", "side population");
  git("checkout", "-q", "main");
  write("docs/trunk.md", "trunk\n");
  git("add", "--", "docs/trunk.md");
  git("commit", "-q", "-m", "trunk population");
  git("merge", "-q", "--no-ff", "--no-commit", "side");
  const expected: string[] = [];
  for (let index = 0; index < 5; index += 1) { const path = "docs/merge-" + String(index) + ".md"; write(path, "merge only\n"); expected.push(path); }
  git("add", "--", ...expected);
  git("commit", "-q", "-m", "merge population");
  const commit = git("rev-parse", "HEAD").trim();
  const parents = git("rev-list", "--parents", "-n", "1", "HEAD").trim().split(" ").slice(1);
  const trace = tracedGit(root, environment);
  const calls = trace.calls;
  const script = 'import {changedFiles} from ' + JSON.stringify(new URL("../../scripts/verification/added-content.ts", import.meta.url).href) + ';process.stdout.write(JSON.stringify(changedFiles(process.argv[1],JSON.parse(process.argv[2]),{kind:"commit",commit:process.argv[3]}).map(file=>file.path)));';
  const paths = JSON.parse(execFileSync(process.execPath, ["--input-type=module", "-e", script, root, JSON.stringify(parents), commit], {cwd:root,encoding:"utf8",env:trace.environment})) as string[];
  assert.deepEqual(paths, expected);
  const invocations = readFileSync(calls,"utf8").trim().split("\n");
  for (const parent of parents) assert.equal(invocations.filter((line) => line.startsWith("diff-tree ") && line.includes(parent)).length, 1, "each actual parent population is read once");
});

test("a new reference's source-parse refusal never echoes a dummy source identifier through the real CLI", (context) => {
  const { root, git, write, environment } = repository();
  write("server/owner.ts", "export const valid = true;\n");
  git("add", "--", "server/owner.ts");
  git("commit", "-q", "-m", "valid source");
  const base = git("rev-parse", "HEAD").trim();
  const marker = "RANGE_PRIVATE_" + "SOURCE_CANARY";
  write("server/owner.ts", `export const ${marker} = 1;\nexport const ${marker} = 2;\n`);
  write("client/use.ts", "/** `server/owner.ts::valid` */\n");
  git("add", "--", "server/owner.ts", "client/use.ts");
  git("commit", "-q", "-m", "invalid source witness");
  const script = fileURLToPath(new URL("../../scripts/verification/added-content.ts", import.meta.url));
  const result = spawnSync(process.execPath, [script, "--range", `${base}..HEAD`], { cwd: root, env: environment, encoding: "utf8" });
  context.diagnostic(JSON.stringify({ nativeStatus: result.status, signal: result.signal,
    canaryPresent: `${result.stdout}${result.stderr}`.includes(marker),
    originalTypeScriptRefusal: result.stderr.includes("added_content_not_typescript"),
    referenceUnjudgedRefusal: result.stderr.includes("repository_reference_unjudged-symbol"),
    stdoutPresent: result.stdout.length > 0 }));
  assert.equal(result.status, 1);
  assert.equal(`${result.stdout}${result.stderr}`.includes(marker), false, "no public output path may echo the source identifier");
  assert.match(result.stderr, /added_content_not_typescript/u, "the original TypeScript refusal remains present");
  assert.match(result.stderr, /repository_reference_unjudged-symbol/u, "the new reference is explicitly unjudged, never claimed valid");
  assert.equal((JSON.parse(result.stdout) as { refusedCommits: number }).refusedCommits, 1);
});
