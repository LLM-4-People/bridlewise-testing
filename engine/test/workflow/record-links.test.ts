/**
 * RECORD LINKS, DRIVEN (`src/workflow/record-links.ts`): every Markdown link
 * names a file or folder of the tree, or a path an evidence manifest records
 * (`evidence:<path>`); a relative link into stored evidence is dead and says
 * how to link it; schemes and bare anchors are not judged. Planted
 * repositories, through the scan the `dead-markdown-links` ratchet and
 * `harness check` run.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { sha256 } from "../../src/kernel/integrity.ts";
import { ROOT_POLICY } from "../../src/kernel/root-policy.ts";
import { STATE_DIRECTORY_NAME, statePath } from "../../src/kernel/product-identity.ts";
import { EVIDENCE_MANIFEST_SCHEMA } from "../../src/workflow/evidence-store.ts";
import { acceptFrozenRecords, deadLinkReason, deadMarkdownLinks, frozenRecordsMessage, repositoryReferenceClaims, syncFrozenRecords, type LinkHoldings } from "../../src/workflow/record-links.ts";

const ENGINE_ROOT_FOR_GUARD = fileURLToPath(new URL("../../", import.meta.url));
import { createTempDir } from "../support/temp-dir.ts";
import { createWorkingCopy } from "../../src/git/working-copy.ts";
import { testGitIdentityEnvironment } from "../support/test-git-identity.ts";
import { repositoryReferenceChanges } from "../../scripts/verification/ratchet-baselines.ts";
import { commitTreeReader, workingTreeReader } from "../../src/git/tree-reader.ts";
import { configuredGitRepository } from "../../src/git/worktree-port.ts";
import { ARCHITECTURE_SOURCE_EXTENSIONS } from "../../src/shared/source-extensions.ts";
import { sourceViewOf } from "../../scripts/verification/source-view.ts";

const POLICY = ROOT_POLICY.workflow.evidenceStore;

function git(root: string, ...args: readonly string[]): string {
  return execFileSync("git", ["-c", "user.name=Links Test", "-c", "user.email=links@example.invalid", ...args], { cwd: root, encoding: "utf8" });
}

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function referenceScan(root: string) {
  git(root, "commit", "-q", "-m", "reference base");
  const base = commitTreeReader(configuredGitRepository({}, root), git(root, "rev-parse", "HEAD").trim());
  return (_root: string) => repositoryReferenceChanges(base, workingTreeReader(root));
}

test("literal references exclude only the owned runtime state directory while Markdown links remain claims", () => {
  const state = statePath("cache", "result.json");
  const lookalike = `${STATE_DIRECTORY_NAME}-archive/result.json`;
  const claims = repositoryReferenceClaims(`\`${state}\` \`${lookalike}\` [state link](${state})`);
  assert.deepEqual(claims.map(({ kind, target }) => ({ kind, target })), [
    { kind: "link", target: state },
    { kind: "literal", target: lookalike },
  ]);
});

test("the tree transition reference guard catches a moved target without changing its Markdown or source referrers", () => {
  const root = realpathSync(createTempDir("reference-move-"));
  git(root, "init", "-q");
  write(root, "server/owner.ts", "export const owner = true;\n");
  write(root, "server/consumer.ts", "/** Owner: `server/owner.ts`. */\nexport const literal = 'server/not-a-reference.ts';\n");
  write(root, "docs/guide.md", "Owner: `server/owner.ts:1–3,5`.\n\n```text\n`server/literal-example.ts`\n```\n`server/<name>.ts` `https://example.invalid/file.ts`\n");
  git(root, "add", "--", "server/owner.ts", "server/consumer.ts", "docs/guide.md");
  const scan = referenceScan(root);
  assert.deepEqual(scan(root), [], "valid references, string literals and fenced examples are near misses");
  write(root, "server/domain/owner.ts", "export const owner = true;\n");
  rmSync(join(root, "server/owner.ts"));
  git(root, "add", "--", "server/owner.ts", "server/domain/owner.ts");
  const stale = scan(root);
  assert.equal(stale.length, 2, "a target-only move invalidates both unchanged referrers");
  assert.ok(stale.some((finding) => finding.where.startsWith("docs/guide.md:1:")));
  assert.ok(stale.some((finding) => finding.where.startsWith("server/consumer.ts:1:")));
  write(root, "server/consumer.ts", "/** Owner: `server/domain/owner.ts`. */\nexport const literal = 'server/not-a-reference.ts';\n");
  write(root, "docs/guide.md", "Owner: `server/domain/owner.ts`.\n");
  assert.deepEqual(scan(root), [], "repairing the actual references clears the registered scan");
});

test("removing an entire target root cannot remove unchanged file and directory references from the reference population", () => {
  for (const directory of ["service", "tools"]) {
    const root = realpathSync(createTempDir("reference-whole-root-"));
    git(root, "init", "-q");
    write(root, `${directory}/owner.ts`, "export const owner = true;\n");
    write(root, "client/consumer.ts", `/** Owner: \`${directory}/owner.ts\`; directory: \`${directory}/\`. */\nexport const consumer = true;\n`);
    write(root, "docs/guide.md", `Owner: \`${directory}/owner.ts\`; directory: \`${directory}/\`.\n`);
    git(root, "add", "--", `${directory}/owner.ts`, "client/consumer.ts", "docs/guide.md");
    const scan = referenceScan(root);
    assert.deepEqual(scan(root), []);
    rmSync(join(root, directory), { recursive: true });
    git(root, "add", "--", `${directory}/owner.ts`);
    assert.equal(scan(root).length, 4, "an absent top-level target remains an explicit claim");
  }
});

test("relative reference identity stays at the referrer's directory and does not borrow another package's target", () => {
  const root = realpathSync(createTempDir("reference-relative-"));
  git(root, "init", "-q");
  write(root, "docs/owner.ts", "export const owner = true;\n");
  write(root, "engine/docs/owner.ts", "export const owner = false;\n");
  write(root, "engine/package.json", "{}\n");
  write(root, "docs/guide.md", "Owner: `./owner.ts`.\n");
  write(root, "client/use.ts", "/** Owner: `../docs/owner.ts`. */\n");
  git(root, "add", "--", "docs", "engine", "client");
  const scan = referenceScan(root);
  assert.deepEqual(scan(root), []);
  rmSync(join(root, "docs/owner.ts"));
  git(root, "add", "--", "docs/owner.ts");
  assert.equal(scan(root).length, 2, "the other package cannot satisfy either unchanged relative citation");
});

test("existing citations retain their base identity while an introduced citation resolves in the candidate package", () => {
  const root = realpathSync(createTempDir("reference-homonym-"));
  git(root, "init", "-q");
  write(root, "engine/package.json", "{}\n");
  write(root, "src/owner.ts", "export const owner = true;\n");
  write(root, "engine/use.ts", "/** `src/owner.ts` */\n");
  git(root, "add", "--", "engine", "src");
  const scan = referenceScan(root);
  rmSync(join(root, "src/owner.ts"));
  write(root, "engine/src/owner.ts", "export const owner = false;\n");
  write(root, "engine/new.ts", "/** `src/owner.ts` */\n");
  const findings = scan(root);
  assert.deepEqual(findings.map((finding) => finding.key), ["engine/use.ts: src/owner.ts"],
    "only the surviving old citation is dangling; the introduced package-local citation is valid");
});

test("an ordinary file cannot satisfy an unchanged explicit directory citation", () => {
  const root = realpathSync(createTempDir("reference-directory-kind-"));
  git(root, "init", "-q");
  write(root, "tools/build.ts", "export const build = true;\n");
  write(root, "client/use.ts", "/** `tools/` */\n");
  git(root, "add", "--", "tools", "client");
  const scan = referenceScan(root);
  rmSync(join(root, "tools"), { recursive: true });
  write(root, "tools", "not a directory\n");
  assert.equal(scan(root).length, 1, "a target-only directory removal cannot borrow its replacement file");
});

test("a directory cannot satisfy a base-proven file citation, and new nested paths use their real namespace", () => {
  const root = realpathSync(createTempDir("reference-file-kind-"));
  git(root, "init", "-q");
  write(root, "server/owner.ts", "export const owner = true;\n");
  write(root, "client/use.ts", "/** `server/owner.ts` */\n");
  git(root, "add", "--", "server", "client");
  const scan = referenceScan(root);
  rmSync(join(root, "server/owner.ts"));
  write(root, "server/owner.ts/nested.ts", "export const nested = true;\n");
  write(root, "client/new.ts", "/** `server/new/deep/missing.ts` */\n");
  git(root, "add", "--", "server", "client/new.ts");
  assert.equal(scan(root).length, 2, "both the removed file and introduced explicit repository claim are refused");
});

test("ambiguous historical prose is not a new baseline, but adding a duplicate explicit broken claim is new work", () => {
  const root = realpathSync(createTempDir("reference-existing-debt-"));
  git(root, "init", "-q");
  write(root, "server/entry.ts", "export const entry = true;\n");
  const prose = "/** `out/build.js` and `server/legacy.ts` */\n";
  write(root, "client/use.ts", `${prose}export const value = 1;\n`);
  git(root, "add", "--", "server", "client");
  const scan = referenceScan(root);
  write(root, "client/use.ts", `${prose}export const value = 2;\n`);
  assert.deepEqual(scan(root), [], "an unrelated edit does not introduce historical or output-path prose");
  write(root, "client/use.ts", `${prose}/** More: \`server/legacy.ts\` */\nexport const value = 2;\n`);
  assert.equal(scan(root).length, 1, "new occurrences of an explicit broken repository claim are refused");
});

test("new symbol claims reuse binding-pattern semantics rather than property keys or string contents", () => {
  const root = realpathSync(createTempDir("reference-binding-pattern-"));
  git(root, "init", "-q");
  write(root, "server/owner.ts", "export const {sourceKey: targetName} = {sourceKey: 1};\nconst normal = true;\nexport {normal as alias};\nconst text = 'notDeclared';\n");
  git(root, "add", "--", "server");
  const scan = referenceScan(root);
  write(root, "client/use.ts", "/** `server/owner.ts::targetName` and server/owner.ts::alias:\n * `server/owner.ts::sourceKey` and `server/owner.ts::notDeclared`\n */\n");
  const findings = scan(root);
  assert.equal(findings.length, 2);
  assert.ok(findings.some((finding) => finding.where.includes("sourceKey")));
  assert.ok(findings.some((finding) => finding.where.includes("notDeclared")));
});

test("a docs-only native transition does not read or lex unchanged source blobs", () => {
  const root = realpathSync(createTempDir("reference-docs-only-"));
  git(root, "init", "-q");
  write(root, "server/owner.ts", "export const owner = true;\n");
  write(root, "docs/guide.md", "Introduction.\n");
  git(root, "add", "--", "server", "docs");
  git(root, "commit", "-q", "-m", "base");
  const repository = configuredGitRepository({}, root);
  const before = commitTreeReader(repository, git(root, "rev-parse", "HEAD").trim());
  write(root, "docs/guide.md", "Owner: `server/owner.ts`.\n");
  git(root, "add", "--", "docs/guide.md");
  git(root, "commit", "-q", "-m", "docs only");
  const after = commitTreeReader(repository, git(root, "rev-parse", "HEAD").trim());
  const sourceReads: string[] = [];
  const observe = (tree: typeof before) => ({ ...tree,
    text: (path: string) => { if (path.endsWith(".ts")) sourceReads.push(path); return tree.text(path); },
    prefetch: (paths: Iterable<string>) => { const selected = [...paths]; sourceReads.push(...selected.filter((path) => path.endsWith(".ts"))); tree.prefetch(selected); },
  });
  assert.deepEqual(repositoryReferenceChanges(observe(before), observe(after)), []);
  assert.deepEqual(sourceReads, [], "native identities keep a docs-only change from becoming a whole source scan");
});

test("symbol-qualified references use the exact owned module's real declarations and exports", () => {
  const root = realpathSync(createTempDir("reference-symbol-"));
  git(root, "init", "-q");
  write(root, "src/data/broker.ts", "export function fetchJson() {}\nexport const blockRefusalOf = true;\n");
  write(root, "server/auth.ts", "const internal = true;\nexport {internal as DUMMY_PASSWORD_HASH};\nconst text = 'notDeclared'; // notDeclared\n");
  write(root, "server/auth/auth.ts", "export function setAuthCookie() {}\n");
  write(root, "server/use.ts", "/** `src/data/broker.ts::fetchJson` and `src/data/broker.ts::blockRefusalOf`.\n * See server/auth/auth.ts::setAuthCookie and server/auth.ts::DUMMY_PASSWORD_HASH.\n */\n");
  write(root, "docs/guide.md", "Use `server/auth.ts::DUMMY_PASSWORD_HASH`.\n");
  git(root, "add", "--", "src", "server", "docs");
  const scan = referenceScan(root);
  assert.deepEqual(scan(root), [], "the three measured auth and broker spellings are valid file-plus-symbol references");
  write(root, "server/auth.ts", "const internal = true;\nexport {internal as RENAMED_HASH};\nconst text = 'DUMMY_PASSWORD_HASH'; // DUMMY_PASSWORD_HASH\n");
  const stale = scan(root);
  assert.deepEqual(stale.map((finding) => finding.key).toSorted(), [
    "docs/guide.md: server/auth.ts::DUMMY_PASSWORD_HASH",
    "server/use.ts: server/auth.ts::DUMMY_PASSWORD_HASH",
  ], "only the two removed alias citations fail; all three actual auth and broker spellings remain valid");
  assert.ok(stale.every((finding) => finding.where.includes("does not declare or export")));
  write(root, "server/use.ts", "/** `src/data/broker.ts::notDeclared` */\n");
  assert.ok(scan(root).some((finding) => finding.where.includes("notDeclared")), "another module or a string/comment cannot declare the symbol");
});

test("lexical comment references cover the shared executable population and template comments without reading source strings", () => {
  const root = realpathSync(createTempDir("reference-population-"));
  git(root, "init", "-q");
  write(root, "server/owner.ts", "export const owner = true;\n");
  for (const extension of ARCHITECTURE_SOURCE_EXTENSIONS) write(root, `client/example${extension}`, "/** `server/owner.ts` */\nconst literal = 'server/absent.ts';\n");
  for (const extension of [".svelte", ".html", ".htm"]) write(root, `client/example${extension}`, "<!-- `server/owner.ts` -->\n<script>const literal = 'server/absent.ts';</script>\n");
  git(root, "add", "--", "server", "client");
  const scan = referenceScan(root);
  assert.deepEqual(scan(root), []);
  rmSync(join(root, "server/owner.ts"));
  git(root, "add", "--", "server/owner.ts");
  const stale = scan(root);
  assert.equal(stale.length, ARCHITECTURE_SOURCE_EXTENSIONS.length + 3);
  assert.equal(new Set(stale.map((finding) => finding.key.split(": ")[0])).size, stale.length);
});

test("lexed markup comment prose preserves its interior and line offsets without filtering its text", () => {
  for (const [source, expected] of [
    ["<!--server/owner.ts::owner-->", "server/owner.ts::owner"],
    ["<!---->", ""],
    ["<!-- -->", ""],
    ["<!-- server/owner.ts::owner -->", "server/owner.ts::owner "],
    ["<!--  server/owner.ts::owner -->", " server/owner.ts::owner "],
    ["<!-- server/owner.ts::owner", "server/owner.ts::owner"],
    ["<!-->", ">"],
    ["<!--->", "->"],
    ["<!-- body --!>", "body --!>"],
    ["<!-- outer <!-- inner -->", "outer <!-- inner "],
  ] as const) {
    assert.deepEqual(sourceViewOf(source, "client/example.svelte").markdownProse(), [
      { line: 1, text: expected, kind: "html-comment" },
    ]);
  }
  assert.deepEqual(sourceViewOf("\n<!--\n`server/owner.ts::owner`\n-->\n", "client/example.html").markdownProse(), [
    { line: 2, text: "\n`server/owner.ts::owner`\n", kind: "html-comment" },
  ]);
});

test("decorated comment fences preserve examples while adjacent line fences cannot swallow a later statement's references", () => {
  const root = realpathSync(createTempDir("reference-comment-fences-"));
  git(root, "init", "-q");
  write(root, "server/owner.ts", "export const owner = true;\n");
  write(root, "client/block.ts", "/**\n * ```text\n * `missing/example.ts` missing/example.ts::example\n * ```\n * Owner: `server/owner.ts`.\n */\n");
  write(root, "client/line.ts", "// ```text\n// missing/example.ts::example\n// ```\n// `server/owner.ts`\nconst boundary = true;\n// `missing/real.ts`\n");
  git(root, "add", "--", "server", "client");
  const scan = referenceScan(root);
  write(root, "client/line.ts", "// ```text\n// missing/example.ts::example\n// ```\n// `server/owner.ts`\nconst boundary = true;\n// `../server/real.ts`\n");
  const stale = scan(root);
  assert.equal(stale.length, 1);
  assert.ok(stale[0]!.where.startsWith("client/line.ts:6:"));
  assert.ok(stale[0]!.where.includes("server/real.ts"));
});

test("adjacent comma and semicolon plain citations remain separate tracked claims", () => {
  const root = realpathSync(createTempDir("reference-plain-separators-"));
  git(root, "init", "-q");
  write(root, "server/a.ts", "export class Foo {}\n");
  write(root, "server/b.ts", "export class Bar {}\n");
  write(root, "client/use.ts", "/** See server/a.ts::Foo,server/b.ts::Bar.\n * See server/a.ts::Foo;server/b.ts::Bar. */\n");
  git(root, "add", "--", "server", "client");
  const scan = referenceScan(root);
  assert.deepEqual(scan(root), []);
  rmSync(join(root, "server/a.ts"));
  git(root, "add", "--", "server/a.ts");
  assert.equal(scan(root).length, 2, "both unchanged real citations to the removed module survive punctuation");
});

test("module symbol citations include local default, named, namespace and type import bindings", () => {
  const root = realpathSync(createTempDir("reference-import-bindings-"));
  git(root, "init", "-q");
  write(root, "server/dep.ts", "export default 1;\nexport const value = 1;\nexport type Kind = string;\n");
  write(root, "server/owner.ts", "import defaultLocal, {value as namedLocal} from './dep.ts';\nimport * as namespaceLocal from './dep.ts';\nimport type {Kind as typeLocal} from './dep.ts';\n");
  git(root, "add", "--", "server");
  const scan = referenceScan(root);
  write(root, "client/use.ts", "/** `server/owner.ts::defaultLocal` `server/owner.ts::namedLocal`\n * `server/owner.ts::namespaceLocal` `server/owner.ts::typeLocal` */\n");
  assert.deepEqual(scan(root), [], "imports are actual bindings of the cited module");
});

test("a named default expression does not declare its internal name in the module", () => {
  const root = realpathSync(createTempDir("reference-expression-bindings-"));
  git(root, "init", "-q");
  write(root, "server/function-expression.ts", "export default (function Hidden() { return 1; });\n");
  write(root, "server/class-expression.ts", "export default (class HiddenClass {});\n");
  write(root, "server/function-declaration.ts", "export default function Visible() {}\n");
  write(root, "server/class-declaration.ts", "export default class VisibleClass {}\n");
  git(root, "add", "--", "server");
  const scan = referenceScan(root);
  write(root, "client/use.ts", "/** `server/function-expression.ts::Hidden` `server/class-expression.ts::HiddenClass`\n * `server/function-declaration.ts::Visible` `server/class-declaration.ts::VisibleClass`\n * `server/function-expression.ts::default` `server/class-expression.ts::default` */\n");
  const findings = scan(root);
  assert.deepEqual(findings.map((finding) => finding.key).toSorted(), [
    "client/use.ts: server/class-expression.ts::HiddenClass",
    "client/use.ts: server/function-expression.ts::Hidden",
  ], "only expression-private names are invalid; named declarations and default exports remain valid");
  assert.ok(findings.every((finding) => finding.kind === "missing-symbol"));
});

test("deadLinkReason: the tree, a folder, an anchor, a scheme, a recorded path, a percent-encoded name — and a relative link into stored evidence", () => {
  const holdings: LinkHoldings = {
    holds: (path) => ["docs", "docs/a.md", "docs/sub", "docs/sub/b c.md"].includes(path),
    recorded: (path) => path === "docs/evidence" || path === "docs/evidence/run.log.txt",
  };
  const document = "docs/sub/b c.md";
  for (const target of ["../a.md", "../a.md#part", "..", "#here", "https://example.invalid", "mailto:x@example.invalid", "b%20c.md",
    `${POLICY.linkScheme}docs/evidence/run.log.txt`, `${POLICY.linkScheme}docs/evidence`]) {
    assert.equal(deadLinkReason(document, target, holdings), undefined, target);
  }
  assert.match(deadLinkReason(document, "../gone.md", holdings)!, /docs\/gone\.md, which the tree does not hold/u);
  assert.match(deadLinkReason(document, `${POLICY.linkScheme}docs/evidence/other.txt`, holdings)!, /no evidence manifest records/u);
  assert.match(deadLinkReason(document, "../evidence/run.log.txt", holdings)!, new RegExp(`link it as ${POLICY.linkScheme}docs/evidence/run\\.log\\.txt`, "u"));
  assert.match(deadLinkReason(document, "%E0%A4%A.md", holdings)!, /which the tree does not hold/u, "a malformed escape is just dead");
  assert.equal(deadLinkReason(document, "/docs/a.md", holdings), undefined, "a root-relative link resolves from the repository's top");
  assert.match(deadLinkReason(document, "/a.md", holdings)!, /names a\.md, which the tree does not hold/u, "…never from the document's folder");
});

test("deadMarkdownLinks: the repository's owned Markdown documents, keyed for the ratchet; an ignored file and an unrecorded evidence path never resolve a link", () => {
  const root = realpathSync(createTempDir("record-links-"));
  git(root, "init", "-q");
  write(root, ".gitignore", "/docs/evidence/\n");
  write(root, `docs/${POLICY.manifestName}`, JSON.stringify({ schema: EVIDENCE_MANIFEST_SCHEMA, entries: [{ path: "docs/evidence/run.log.txt", sha256: sha256("run\n"), size: 4, mode: "0644" }] }));
  write(root, "docs/evidence/run.log.txt", "run\n");
  write(root, "docs/report.md", [
    "[stored](evidence:docs/evidence/run.log.txt)",
    "[materialized copy](evidence/run.log.txt)",
    "[unrecorded](evidence:docs/evidence/gone.txt)",
    "[sibling](notes.md) [draft](draft.md)",
  ].join("\n"));
  write(root, "docs/notes.md", "[back](report.md)\n");
  write(root, "docs/draft.md", "untracked but not ignored: owned\n");
  git(root, "add", "--", ".gitignore", `docs/${POLICY.manifestName}`, "docs/report.md", "docs/notes.md");
  const dead = deadMarkdownLinks(root);
  assert.deepEqual(dead.map((link) => link.key), ["docs/report.md: evidence/run.log.txt", "docs/report.md: evidence:docs/evidence/gone.txt"]);
  assert.deepEqual(dead.map((link) => link.where), [
    "docs/report.md:2: evidence/run.log.txt names docs/evidence/run.log.txt, which is held in the evidence store, not the tree: link it as evidence:docs/evidence/run.log.txt",
    "docs/report.md:3: evidence:docs/evidence/gone.txt names docs/evidence/gone.txt, which no evidence manifest records",
  ]);
});

test("deadMarkdownLinks reads links with the one Markdown parser: titled, angle-bracket and reference links are judged; code is never a link; a frozen record's links are history (correctness N6, design H4)", () => {
  const root = realpathSync(createTempDir("record-links-grammar-"));
  git(root, "init", "-q");
  write(root, "docs/real.md", "# real\n");
  write(root, "docs/live.md", [
    "[titled](gone-titled.md \"A title\") [angled](<gone angled.md>) [ok](real.md \"fine\")",
    "[ref][r] and [kept][k]",
    "`REGISTRY[name](n)` and ``a [x](gone-in-code.md) b``",
    "```",
    "[fenced](gone-fenced.md)",
    "```",
    "[root](/docs/real.md) [rootless](/real.md)",
    "",
    "[r]: gone-ref.md",
    "[k]: real.md",
  ].join("\n"));
  const frozenRoot = ROOT_POLICY.verification.frozenRecordRoots[0]!;
  write(root, `${frozenRoot}old.md`, "[history](gone-forever.md)\n");
  write(root, "docs/history-link.md", `[into the archive](/${frozenRoot}old.md) [missing archive file](/${frozenRoot}never.md)\n`);
  git(root, "add", "-A");
  assert.deepEqual(deadMarkdownLinks(root).map((link) => link.key), [
    `docs/history-link.md: /${frozenRoot}never.md`,
    "docs/live.md: gone-titled.md",
    "docs/live.md: gone angled.md",
    "docs/live.md: /real.md",
    "docs/live.md: gone-ref.md",
  ]);
});

function frozenRepository(prefix: string): Readonly<{ repo: string; git: (...args: string[]) => string; frozenRoot: string }> {
  const frozenRoot = ROOT_POLICY.verification.frozenRecordRoots[0]!;
  const repo = realpathSync(createTempDir(prefix));
  const git = (...args: string[]): string => execFileSync("git", args, { cwd: repo, encoding: "utf8", env: { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null", ...testGitIdentityEnvironment() } });
  git("init", "-q", "-b", "main");
  mkdirSync(join(repo, frozenRoot), { recursive: true });
  mkdirSync(join(repo, "docs"), { recursive: true });
  writeFileSync(join(repo, frozenRoot, "x.md"), "history\n");
  writeFileSync(join(repo, frozenRoot, "gone.md"), "history\n");
  writeFileSync(join(repo, "live.md"), "live\n");
  assert.equal(syncFrozenRecords(repo, true).status, "regenerated");
  git("add", "-A");
  git("commit", "-s", "-q", "-m", "history");
  return { repo, git, frozenRoot };
}

test("THE FROZEN ROOTS' CONTENT IS PINNED, APPEND-ONLY: an edit, an addition, a type change and a removal each make the manifest stale, by path; a live path never does; sync ADDS a new record but never re-pins an edited or removed one, which only `harness frozen accept --reason` does, recorded (design NH-A, security MF-8, round 13 item 11)", () => {
  const { repo, frozenRoot } = frozenRepository("frozen-content-");
  const manifest = ROOT_POLICY.verification.frozenRecordManifest;
  assert.deepEqual(syncFrozenRecords(repo, false), { status: "current", converged: true, changed: [], altered: [] });
  writeFileSync(join(repo, "live.md"), "edited live\n");
  assert.equal(syncFrozenRecords(repo, false).status, "current", "a live document is not frozen");
  writeFileSync(join(repo, frozenRoot, "x.md"), "history, rewritten\n");
  writeFileSync(join(repo, frozenRoot, "new.md"), "a new record\n");
  rmSync(join(repo, frozenRoot, "gone.md"));
  const altered = [`${frozenRoot}gone.md`, `${frozenRoot}x.md`];
  assert.deepEqual(syncFrozenRecords(repo, false), { status: "stale", converged: false, changed: [`${frozenRoot}gone.md`, `${frozenRoot}new.md`, `${frozenRoot}x.md`], altered });
  const before = readFileSync(join(repo, manifest), "utf8");
  // Sync pins the NEW record and leaves the edited and removed ones as drift: it never re-blesses history.
  assert.deepEqual(syncFrozenRecords(repo, true), { status: "stale", converged: false, changed: altered, altered });
  const afterSync = readFileSync(join(repo, manifest), "utf8");
  assert.ok(afterSync.includes(`"${frozenRoot}new.md": "${sha256("a new record\n")}"`), "one reviewable line per pinned record");
  assert.ok(afterSync.includes(`"${frozenRoot}x.md": "${sha256("history\n")}"`) && afterSync.includes("gone.md"), "the pinned digests are untouched");
  assert.notEqual(afterSync, before);
  // The explicit door: a reason is required, only a pinned and changed record is accepted, and each acceptance is recorded.
  assert.throws(() => acceptFrozenRecords(repo, [`${frozenRoot}x.md`], " "), (error: unknown) => (error as { code?: string }).code === "frozen_accept_reason_missing");
  assert.throws(() => acceptFrozenRecords(repo, [`${frozenRoot}new.md`], "why"), (error: unknown) => (error as { code?: string }).code === "frozen_accept_unchanged");
  assert.throws(() => acceptFrozenRecords(repo, ["docs/live.md"], "why"), (error: unknown) => (error as { code?: string }).code === "frozen_accept_not_pinned");
  const accepted = acceptFrozenRecords(repo, altered, "the imported record was corrected by its author", new Date("2026-10-11T00:00:00.000Z"));
  assert.deepEqual(accepted, { status: "current", converged: true, changed: [], altered: [] });
  const afterAccept = JSON.parse(readFileSync(join(repo, manifest), "utf8")) as { files: Record<string, string>; acceptances: unknown[] };
  assert.equal(afterAccept.files[`${frozenRoot}x.md`], sha256("history, rewritten\n"));
  assert.equal(afterAccept.files[`${frozenRoot}gone.md`], undefined, "a removal leaves the manifest by its acceptance");
  assert.deepEqual(afterAccept.acceptances, [
    { path: `${frozenRoot}gone.md`, from: sha256("history\n"), to: null, reason: "the imported record was corrected by its author", acceptedAt: "2026-10-11T00:00:00.000Z" },
    { path: `${frozenRoot}x.md`, from: sha256("history\n"), to: sha256("history, rewritten\n"), reason: "the imported record was corrected by its author", acceptedAt: "2026-10-11T00:00:00.000Z" },
  ]);
  rmSync(join(repo, frozenRoot, "x.md"));
  symlinkSync("../../live.md", join(repo, frozenRoot, "x.md"));
  assert.deepEqual(syncFrozenRecords(repo, false).changed, [`${frozenRoot}x.md`], "a record replaced by a link is a change");
  writeFileSync(join(repo, manifest), "{}\n");
  assert.throws(() => syncFrozenRecords(repo, false), /not a frozen-records manifest/u, "a hand-broken manifest is refused by name");
});

test("a frozen record's MODE is part of what is pinned (correctness FR-L1): turning the execute bit on is a change, by path, and turning it back is current again", () => {
  const { repo, frozenRoot } = frozenRepository("frozen-mode-");
  const record = join(repo, frozenRoot, "x.md");
  chmodSync(record, 0o755);
  assert.deepEqual(syncFrozenRecords(repo, false).changed, [`${frozenRoot}x.md`], "the execute bit is a change");
  assert.deepEqual(syncFrozenRecords(repo, true).altered, [`${frozenRoot}x.md`], "sync never re-pins it");
  chmodSync(record, 0o644);
  assert.deepEqual(syncFrozenRecords(repo, false), { status: "current", converged: true, changed: [], altered: [] });
});

test("A HAND EDIT of the manifest that re-pins or drops a frozen record is refused by name; the same change through `harness frozen accept --reason` passes (design MED-3, the reviewer's hand edit)", () => {
  const { repo, git, frozenRoot } = frozenRepository("frozen-hand-edit-");
  const manifestPath = join(repo, ROOT_POLICY.verification.frozenRecordManifest);
  const committed = readFileSync(manifestPath, "utf8");
  // The reviewer's edit: rewrite a pinned record and set its digest by hand; delete a second record with its pin.
  writeFileSync(join(repo, frozenRoot, "x.md"), "history, rewritten\n");
  rmSync(join(repo, frozenRoot, "gone.md"));
  const hand = JSON.parse(committed) as { files: Record<string, string> };
  hand.files[`${frozenRoot}x.md`] = sha256("history, rewritten\n");
  delete hand.files[`${frozenRoot}gone.md`];
  writeFileSync(manifestPath, `${JSON.stringify(hand, null, 2)}\n`);
  const refused = syncFrozenRecords(repo, false);
  assert.equal(refused.converged, false);
  assert.deepEqual(refused.unaccepted, [`${frozenRoot}gone.md`, `${frozenRoot}x.md`]);
  assert.match(frozenRecordsMessage(refused), /re-pins or drops a record with no acceptance/u);
  assert.equal(syncFrozenRecords(repo, true).converged, false, "sync never blesses it");
  // The same change, through the door: restored pins, then accepted with a reason.
  writeFileSync(manifestPath, committed);
  assert.deepEqual(acceptFrozenRecords(repo, [`${frozenRoot}gone.md`, `${frozenRoot}x.md`], "corrected by its author"), { status: "current", converged: true, changed: [], altered: [] });
  // Committed, the next change is judged against the new HEAD; and a rewritten earlier acceptance is refused.
  git("add", "-A");
  git("commit", "-s", "-q", "-m", "accepted");
  const accepted = JSON.parse(readFileSync(manifestPath, "utf8")) as { acceptances: { reason: string }[] };
  accepted.acceptances[0]!.reason = "a reason rewritten later";
  writeFileSync(manifestPath, `${JSON.stringify(accepted, null, 2)}\n`);
  assert.deepEqual(syncFrozenRecords(repo, false).unaccepted, [`${ROOT_POLICY.verification.frozenRecordManifest} (an earlier acceptance was rewritten or removed)`]);
});

test("a DELETED manifest cannot launder an edit (sync would write a fresh one that pins the edited bytes: refused against HEAD's pins); a narrowed copy that leaves the manifest out judges nothing (round 14)", () => {
  const { repo, git, frozenRoot } = frozenRepository("frozen-launder-");
  const manifestPath = join(repo, ROOT_POLICY.verification.frozenRecordManifest);
  writeFileSync(join(repo, frozenRoot, "x.md"), "history, rewritten\n");
  rmSync(manifestPath);
  const laundered = syncFrozenRecords(repo, true);
  assert.equal(laundered.converged, false, "a fresh manifest that re-pins an edited record is refused");
  assert.deepEqual(laundered.unaccepted, [`${frozenRoot}x.md`]);
  // A narrowed copy (the manifest and a record marked skip-worktree and absent, as working-copy `include` leaves
  // them) is judged by git's view: current against its pins, and nothing is written.
  git("checkout", "--", ".");
  rmSync(manifestPath, { force: true });
  rmSync(join(repo, frozenRoot, "gone.md"), { force: true });
  git("update-index", "--skip-worktree", "--", ROOT_POLICY.verification.frozenRecordManifest, `${frozenRoot}gone.md`);
  assert.deepEqual(syncFrozenRecords(repo, true), { status: "current", converged: true, changed: [], altered: [] });
  assert.equal(existsSync(manifestPath), false, "and writes none");
});

test("A FLAG NEVER SWITCHES THE FROZEN CHECK OFF (the round-14 check's reproduction): an edited record with the manifest marked skip-worktree and removed is refused against the manifest the index holds; a flagged path whose disk copy is populated, and an assume-unchanged one, are refused naming the flag; the commit hook's staged copy is refused alike", () => {
  const { repo, git, frozenRoot } = frozenRepository("frozen-flags-");
  const manifest = ROOT_POLICY.verification.frozenRecordManifest;
  // The reviewer's case, through the real check.
  writeFileSync(join(repo, frozenRoot, "x.md"), "history, rewritten\n");
  git("update-index", "--skip-worktree", "--", manifest);
  rmSync(join(repo, manifest));
  const refused = syncFrozenRecords(repo, false);
  assert.equal(refused.converged, false, "the edit is still seen: the pins come from the index");
  assert.deepEqual(refused.altered, [`${frozenRoot}x.md`]);
  // The hook's path: the staged tree is materialized from the index, as `materializeStagedTree` does.
  git("add", "--", `${frozenRoot}x.md`);
  const staged = join(createTempDir("frozen-flags-staged-"), "copy");
  createWorkingCopy({ sourceRoot: repo, targetRoot: staged, git: "staged" });
  assert.equal(syncFrozenRecords(staged, false).converged, false, "the hook's staged copy refuses the edit too");
  // A flagged path whose disk copy is there: an edit git would not see, refused by its flag.
  writeFileSync(join(repo, manifest), git("show", `HEAD:${manifest}`));
  const hidden = syncFrozenRecords(repo, false);
  assert.deepEqual(hidden.hidden, [`${manifest} (skip-worktree)`]);
  assert.match(frozenRecordsMessage(hidden), /flagged so that git does not look at its disk bytes/u);
  git("update-index", "--no-skip-worktree", "--", manifest);
  git("update-index", "--assume-unchanged", "--", `${frozenRoot}gone.md`);
  assert.deepEqual(syncFrozenRecords(repo, false).hidden, [`${frozenRoot}gone.md (assume-unchanged)`]);
  assert.throws(() => acceptFrozenRecords(repo, [`${frozenRoot}x.md`], "why"), (error: unknown) => (error as { code?: string }).code === "frozen_accept_flagged");
});

test("A MERGE carries frozen records with their pinned manifest and passes; one that adds a record without its manifest change is stale at the merge's check (the merge-shaped staged probe NH-A named)", () => {
  const { repo, git, frozenRoot } = frozenRepository("frozen-merge-");
  git("checkout", "-q", "-b", "round");
  writeFileSync(join(repo, frozenRoot, "closed-round.md"), "a closed round's record\n");
  syncFrozenRecords(repo, true);
  git("add", "-A");
  git("commit", "-s", "-q", "-m", "records");
  git("checkout", "-q", "-b", "unpinned", "main");
  writeFileSync(join(repo, frozenRoot, "unpinned.md"), "slipped in\n");
  git("add", "-A");
  git("commit", "-s", "-q", "-m", "unpinned");
  git("checkout", "-q", "main");
  git("merge", "--signoff", "-q", "--no-ff", "--no-commit", "round");
  assert.deepEqual(syncFrozenRecords(repo, false), { status: "current", converged: true, changed: [], altered: [] }, "a reviewed addition merges");
  git("commit", "-s", "-q", "-m", "merge round");
  git("merge", "--signoff", "-q", "--no-ff", "--no-commit", "unpinned");
  assert.deepEqual(syncFrozenRecords(repo, false).changed, [`${frozenRoot}unpinned.md`], "an unpinned addition is named at the merge");
});

test("the commit and merge hooks judge frozen content by the ONE check over the STAGED tree on every commit (harness check's step, or the same check alone when the engine leg does not run), never by a commit-time list of their own", () => {
  const guard = readFileSync(join(ENGINE_ROOT_FOR_GUARD, "scripts", "commit-guard.ts"), "utf8");
  assert.doesNotMatch(guard, /frozenRecordRoots|frozenRecordManifest|frozenRecordDigests/u, "no second frozen-root rule in the hook");
  assert.match(guard, /syncFrozenRecords\(stagedTree, false\)/u, "the one check, over the staged tree, when harness check does not run");
  assert.match(guard, /index: indexFilePath\(repositoryRoot, "inherited"\)/u, "the staged tree is materialized from the index being committed");
  assert.match(guard, /"harness", "check", "--skip-typecheck"/u, "the staged tree's check runs the frozen-records step");
  const commands = readFileSync(join(ENGINE_ROOT_FOR_GUARD, "src", "workflow", "harness-commands.ts"), "utf8");
  assert.match(commands, /syncFrozenRecords\(trackedTop\(root\), false\)/u, "harness check verifies the pinned content");
  assert.match(commands, /syncFrozenRecords\(trackedTop\(root\), write\)/u, "harness regenerate (sync) writes it");
});
