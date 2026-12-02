/**
 * THE MODULE REGISTRAR AND THE MODULE DECISIONS (#221): every source module
 * under the source roots IS a module (the census), classified by its folder
 * unless a decision says otherwise; the decisions file holds only what is
 * decided, one line each, in one form; nothing a source says is committed; and
 * two branches that add modules, or decide about different modules, merge.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import {
  compareModuleRegistrations,
  generateModuleRegistrarReport,
  parseModuleRegistrarReport,
  MODULE_REGISTRAR_SCHEMA_VERSION,
  type ModuleRegistrarReport,
} from "../../src/workflow/module-registrar.ts";
import { architectureManifestOf, type ArchitectureDirectoryDefault, type ArchitectureModuleEntry } from "../../src/architecture-manifest.ts";
import { ARCHITECTURE_DIRECTORY_DEFAULTS, ARCHITECTURE_MODULES } from "../../src/architecture-modules.ts";
import {
  ARCHITECTURE_MODULES_PATH,
  architectureModulesText,
  readArchitectureModuleDecisions,
  architectureModuleDecisionFamilyTexts,
  architectureModuleDecisionPaths,
  architectureModuleDecisionSources,
  readArchitectureModuleDecisionFamily,
  type ArchitectureModuleDecisionText,
  type ArchitectureModuleDecisions,
} from "../../src/workflow/architecture-module-entries.ts";
import { architectureSourcePaths, repositoryArchitectureManifest } from "../../scripts/verification/architecture.ts";
import { verifyS1Structure } from "../../scripts/tooling/s1-verification.ts";
import { makeRuntimeCandidate, removeOwnedTemporaryDirectories } from "../support/s1-scenario-shared.ts";
import { createTempDir } from "../support/temp-dir.ts";
import { canonicalJson, sha256 } from "../../src/kernel/integrity.ts";
import { journalPathFor, journalsUnder, recoverJournaledCommit } from "../../src/filesystem/journaled-commit.ts";
import { engineModuleSourceRelative } from "../support/module-resolver.ts";
import { createRepositoryWorkingCopy, engineGeneratorPopulation, removeRepositoryLocalTemporaryDirectory } from "../support/repository-local-temporary.ts";

const ROOT = process.cwd();
const DECISIONS_TEXT = (): string => readFileSync(join(ROOT, ARCHITECTURE_MODULES_PATH), "utf8");
const DECISIONS = { defaults: ARCHITECTURE_DIRECTORY_DEFAULTS, entries: ARCHITECTURE_MODULES } as const;

let cachedReport: ModuleRegistrarReport | null = null;
/** The real project's report, computed once (it analyses every source). */
function report(): ModuleRegistrarReport {
  cachedReport ??= generateModuleRegistrarReport(ROOT);
  return cachedReport;
}

/** git's own three-way merge of one file: the merged text and the number of conflicts (its exit status). */
function mergeFile(ours: string, base: string, theirs: string): Readonly<{ text: string; conflicts: number }> {
  const directory = createTempDir("registrar-merge-");
  try {
    for (const [name, text] of [["ours", ours], ["base", base], ["theirs", theirs]] as const) writeFileSync(join(directory, name), text);
    const merged = spawnSync("git", ["merge-file", "-p", "ours", "base", "theirs"], { cwd: directory, encoding: "utf8" });
    assert.ok(merged.status !== null && merged.status >= 0, merged.stderr);
    return { text: merged.stdout, conflicts: merged.status };
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("ModuleRegistrar: the census is every source module under the source roots, sorted and frozen", () => {
  const census = architectureSourcePaths(ROOT);
  assert.ok(census.length >= 700, `the census collapsed to ${String(census.length)}`);
  assert.ok(Object.isFrozen(census));
  assert.deepEqual([...census], [...census].toSorted());
  for (const expected of [
    engineModuleSourceRelative("integrity.ts"),
    engineModuleSourceRelative("kernel/errors.ts"),
    "src/architecture-manifest.ts",
    ARCHITECTURE_MODULES_PATH,
    "src/workflow/module-registrar.ts",
    "src/workflow/harness-commands.ts",
  ]) {
    assert.ok(census.includes(expected), `missing ${expected}`);
  }
  // Every census module is classified: the manifest of the tree derives one module per path.
  assert.deepEqual(repositoryArchitectureManifest(ROOT).modules.map((module) => module.path), [...census]);
});

test("ModuleRegistrar: the real project has no drift and its decisions file is in its one form", () => {
  const r = report();
  assert.equal(r.driftedModules, 0, `drift: ${r.drift.map((entry) => entry.path).join(", ")}`);
  assert.equal(r.entriesCurrent, true);
  assert.equal(r.postWrite, null, "read-only");
  assert.deepEqual(compareModuleRegistrations(ROOT), []);
});

test("ModuleRegistrar: the report is valid, frozen, integrity-checked and parses back", () => {
  const r = report();
  assert.equal(r.schemaVersion, MODULE_REGISTRAR_SCHEMA_VERSION);
  assert.ok(r.totalSourceModules > 0 && r.moduleDecisions > 0);
  assert.ok(Object.isFrozen(r));
  const { integrityHash, ...unsigned } = r;
  assert.equal(sha256(canonicalJson(unsigned)), integrityHash);
  const parsed = parseModuleRegistrarReport(JSON.parse(canonicalJson(r)));
  assert.equal(parsed.totalSourceModules, r.totalSourceModules);
  assert.throws(() => parseModuleRegistrarReport(null), /must be an object/);
  const wrongSchema = JSON.parse(canonicalJson(r));
  wrongSchema.schemaVersion = "wrong";
  assert.throws(() => parseModuleRegistrarReport(wrongSchema), /schema version/);
  const tampered = JSON.parse(canonicalJson(r));
  tampered.integrityHash = "0".repeat(64);
  assert.throws(() => parseModuleRegistrarReport(tampered), /integrity is invalid/);
});

test("ModuleRegistrar: the decisions file is its own one form, holds only decisions, and commits nothing a source says", () => {
  const text = DECISIONS_TEXT();
  const decisions = readArchitectureModuleDecisions(text);
  assert.equal(architectureModulesText(decisions), text, "the committed file is its own canonical rendering");
  assert.deepEqual(decisions, { defaults: [...ARCHITECTURE_DIRECTORY_DEFAULTS], entries: [...ARCHITECTURE_MODULES] }, "the reader and the import agree");
  assert.doesNotMatch(text, /namesSha256|exportCount|publicApi|\bdependencies:/u, "a count, name hash or edge list is derived by the check, never committed");
  const census = architectureSourcePaths(ROOT);
  assert.ok(decisions.entries.length < census.length / 2, `only the exceptions are recorded (${String(decisions.entries.length)} of ${String(census.length)})`);
  // The composition roots are the decisions' roles, never a second list.
  const manifest = repositoryArchitectureManifest(ROOT);
  for (const [realm, roots] of Object.entries(manifest.compositionRoots)) {
    assert.deepEqual(roots, manifest.modules.filter((module) => module.realm === realm && module.compositionRoot).map((module) => module.path), realm);
  }
});

test("ModuleRegistrar: a plain new module needs no decision — adding modules A and B in two branches changes nothing here; decisions about different modules merge", async () => {
  // Two new modules in ONE folder (the worst case for a sorted list): neither changes the decisions.
  const census = architectureSourcePaths(ROOT);
  const withNew = [...census, "src/workflow/zz-added-on-one-branch.ts", "src/workflow/zz-added-on-another.ts"];
  const manifest = architectureManifestOf(withNew);
  const added = manifest.modules.filter((module) => module.path.includes("zz-added"));
  assert.deepEqual(added.map((module) => [module.id, module.owner]), [["src-workflow-zz-added-on-another", architectureManifestOf(["src/workflow/x.ts"]).modules[0]!.owner], ["src-workflow-zz-added-on-one-branch", architectureManifestOf(["src/workflow/x.ts"]).modules[0]!.owner]], "classified by their folder");
  assert.equal(architectureModulesText(DECISIONS), DECISIONS_TEXT(), "the decisions do not depend on the census");
  // Two branches each decide about a different module: one line each, a clean merge.
  const base = DECISIONS_TEXT();
  const decide = (path: string, owner: string): string => architectureModulesText({ ...DECISIONS, entries: [...DECISIONS.entries.filter((entry) => entry.path !== path), { ...(DECISIONS.entries.find((entry) => entry.path === path) ?? { path }), owner }] });
  const ours = decide(DECISIONS.entries[10]!.path, "owner-on-one-branch");
  const theirs = decide(DECISIONS.entries[200]!.path, "owner-on-another");
  const merged = mergeFile(ours, base, theirs);
  assert.equal(merged.conflicts, 0, merged.text);
  assert.equal(merged.text, architectureModulesText({ ...readArchitectureModuleDecisions(ours), entries: readArchitectureModuleDecisions(ours).entries.map((entry) => entry.path === DECISIONS.entries[200]!.path ? { ...entry, owner: "owner-on-another" } : entry) }));
});

test("ModuleRegistrar: decisions are read as data — a non-literal, an unknown or a missing field is refused by name; a module no folder classifies is refused", () => {
  const one = (line: string): string => architectureModulesText({ defaults: [], entries: [] }).replace("export const ARCHITECTURE_MODULES: readonly ArchitectureModuleEntry[] = [\n", `export const ARCHITECTURE_MODULES: readonly ArchitectureModuleEntry[] = [\n${line}\n`);
  assert.deepEqual(readArchitectureModuleDecisions(one('  { owner: "o", path: "src/a.ts" },')).entries, [{ path: "src/a.ts", owner: "o" }], "any property order");
  for (const [line, said] of [
    ['  { path: `src/${"a"}.ts`, owner: "o" },', /not a literal/u],
    ['  { path: "src/a.ts", namesSha256: "x" },', /not a module decision/u],
    ['  { owner: "o" },', /path/u],
  ] as const) {
    assert.throws(() => readArchitectureModuleDecisions(one(line)), (error: unknown) => (error as { code?: string }).code === "architecture_modules_invalid" && said.test((error as Error).message), line);
  }
  assert.throws(() => architectureModulesText({ defaults: [], entries: [{ path: "src/a.ts", owner: "x" }, { path: "src/a.ts", owner: "y" }] }), /two lines decide the path src\/a\.ts/u);
  assert.throws(() => architectureManifestOf(["elsewhere/a.ts"]), (error: unknown) => (error as { code?: string }).code === "architecture_module_unclassified");
  // A field equal to what is derived is never written; an entry left with nothing is dropped.
  const folder = ARCHITECTURE_DIRECTORY_DEFAULTS.find((entry) => entry.directory === "src/workflow/")!;
  assert.equal(architectureModulesText({ defaults: [folder], entries: [{ path: "src/workflow/a.ts", id: "src-workflow-a", owner: folder.owner } as ArchitectureModuleEntry] }), architectureModulesText({ defaults: [folder], entries: [] }));
});

test("ModuleRegistrar: write mode removes the decision of a deleted module and reports clean", () => {
  const tmpDir = createTempDir("registrar-postwrite-");
  try {
    mkdirSync(join(tmpDir, "src"), { recursive: true });
    writeFileSync(join(tmpDir, ARCHITECTURE_MODULES_PATH), DECISIONS_TEXT());
    // Only the decisions file exists: every decision but its own names a deleted module.
    const own = ARCHITECTURE_MODULES.some((entry) => entry.path === ARCHITECTURE_MODULES_PATH) ? 1 : 0;
    const r = generateModuleRegistrarReport(tmpDir, { write: true });
    assert.equal(r.postWrite?.removedModules, ARCHITECTURE_MODULES.length - own);
    assert.equal(r.postWrite?.clean, true);
    assert.deepEqual(readArchitectureModuleDecisions(readFileSync(join(tmpDir, ARCHITECTURE_MODULES_PATH), "utf8")).entries.map((entry) => entry.path), own === 1 ? [ARCHITECTURE_MODULES_PATH] : []);
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("ModuleRegistrar: write mode reads stable sources once, refreshes each invocation, and refuses edits during its read-back", () => {
  const directory = createTempDir("registrar-source-observation-");
  try {
    const initial = architectureModulesText({ defaults: [{ directory: "src/", realm: "runtime", layer: "domain", owner: "fixture" }], entries: [] });
    const plain = "export const value = 1;\n";
    const entry = "if (import.meta.url === process.argv[1]) {}\n";
    const roots = ["stable", "edited", "added"].map((name) => join(directory, name));
    for (const root of roots) {
      mkdirSync(join(root, "src"), { recursive: true });
      writeFileSync(join(root, ARCHITECTURE_MODULES_PATH), initial);
      writeFileSync(join(root, "src", "main.ts"), entry);
      writeFileSync(join(root, "src", "plain.ts"), plain);
    }
    // The child isolates its fs interception from the test process. Count an
    // unchanged source's real reads, then plant changes at the actual
    // post-write decisions read; no timing assertion or altered registrar.
    const script = [
      `import fs from "node:fs";`,
      `import { join } from "node:path";`,
      `import { syncBuiltinESMExports } from "node:module";`,
      `const { generateModuleRegistrarReport } = await import(${JSON.stringify(new URL("../../src/workflow/module-registrar.ts", import.meta.url).href)});`,
      `const roots = ${JSON.stringify(roots)}, initial = ${JSON.stringify(initial)}, entry = ${JSON.stringify(entry)};`,
      `const watched = join(roots[0], "src", "plain.ts");`,
      `const read = fs.readFileSync; let reads = 0; let race;`,
      `fs.readFileSync = (path, ...rest) => {`,
      `  const value = read(path, ...rest);`,
      `  if (path === watched) reads += 1;`,
      `  if (race && !race.fired && path === race.decisions && value !== initial) {`,
      `    race.fired = true; fs.writeFileSync(race.target, entry);`,
      `  }`,
      `  return value;`,
      `};`,
      `syncBuiltinESMExports();`,
      `const first = generateModuleRegistrarReport(roots[0], { write: true });`,
      `const firstReads = reads; reads = 0;`,
      `fs.writeFileSync(watched, entry);`,
      `const next = generateModuleRegistrarReport(roots[0], { write: true });`,
      `const nextReads = reads;`,
      `const changes = roots.slice(1).map((root, index) => {`,
      `  race = { decisions: join(root, ${JSON.stringify(ARCHITECTURE_MODULES_PATH)}), target: join(root, "src", index === 0 ? "plain.ts" : "added.ts"), fired: false };`,
      `  const result = generateModuleRegistrarReport(root, { write: true });`,
      `  const fired = race.fired; race = undefined;`,
      `  const fresh = generateModuleRegistrarReport(root, { write: true });`,
      `  return { fired, clean: result.postWrite.clean, freshClean: fresh.postWrite.clean, freshMarked: fresh.postWrite.markedModules };`,
      `});`,
      `console.log(JSON.stringify({ firstReads, firstClean: first.postWrite.clean, firstMarked: first.postWrite.markedModules, nextReads, nextClean: next.postWrite.clean, nextMarked: next.postWrite.markedModules, changes }));`,
    ].join("\n");
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    const result = JSON.parse(child.stdout.trim().split("\n").at(-1)!);
    assert.deepEqual(result, {
      firstReads: 1,
      firstClean: true,
      firstMarked: 1,
      nextReads: 1,
      nextClean: true,
      nextMarked: 1,
      changes: [
        { fired: true, clean: false, freshClean: true, freshMarked: 1 },
        { fired: true, clean: false, freshClean: true, freshMarked: 1 },
      ],
    }, "stable facts must be read once, later invocations must refresh, and a changed source or population must never return clean from old facts");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("ModuleRegistrar: a file out of its one form is reported and rewritten", () => {
  const copy = createRepositoryWorkingCopy("registrar-form-", { include: engineGeneratorPopulation });
  try {
    const path = join(copy.engineRoot, ARCHITECTURE_MODULES_PATH);
    const current = readFileSync(path, "utf8");
    const lines = current.split("\n");
    const first = lines.findIndex((line) => line.startsWith("  { path: "));
    [lines[first], lines[first + 1]] = [lines[first + 1]!, lines[first]!];
    writeFileSync(path, lines.join("\n"));
    assert.equal(generateModuleRegistrarReport(copy.engineRoot).entriesCurrent, false, "an unsorted file is not current");
    assert.equal(generateModuleRegistrarReport(copy.engineRoot, { write: true }).postWrite?.clean, true);
    assert.equal(readFileSync(path, "utf8"), current);
  } finally {
    removeRepositoryLocalTemporaryDirectory(copy.root);
  }
});

test("ModuleRegistrar: a module that BECAME a direct-execution entrypoint is marked a composition root; declared roots stay", () => {
  // The flag used to be derived at first registration only: `scripts/post-commit.ts`
  // was registered before it gained its entry guard, stayed unmarked, and the
  // command-effect census refused it with no generator able to fix it. The
  // correction is one-directional: the roots the detector cannot see (top-level
  // programs such as the commit guard, worker entries) are declared and kept.
  const entry = "scripts/post-commit.ts";
  assert.equal(ARCHITECTURE_MODULES.find((module) => module.path === entry)?.compositionRoot, true, `${entry} is not marked in the decisions this test starts from`);
  const unmarked = { ...DECISIONS, entries: ARCHITECTURE_MODULES.map((module) => (module.path === entry ? { ...module, compositionRoot: false, executionBoundary: "pure" } as const : module)) };
  const detected = compareModuleRegistrations(ROOT, unmarked);
  assert.deepEqual(detected.map((module) => module.path), [entry], "an unmarked entrypoint is drift, and only it");
  const declaredRoot = "scripts/commit-guard.ts";
  assert.equal(ARCHITECTURE_MODULES.find((module) => module.path === declaredRoot)?.compositionRoot, true);

  // The correction, on the FILE, the way `harness sync` runs it (a fresh process).
  const copy = createRepositoryWorkingCopy("registrar-entry-", { include: engineGeneratorPopulation });
  try {
    const path = join(copy.engineRoot, ARCHITECTURE_MODULES_PATH);
    const current = readFileSync(path, "utf8");
    writeFileSync(path, architectureModulesText(unmarked));
    assert.notEqual(readFileSync(path, "utf8"), current);
    const register = spawnSync(process.execPath, [join(copy.engineRoot, "src", "cli.ts"), "harness", "register", "--write"], { cwd: copy.engineRoot, encoding: "utf8" });
    assert.equal(register.status, 0, register.stderr);
    assert.equal(readFileSync(path, "utf8"), current, "the correction marks exactly that module, nothing else");
  } finally {
    removeRepositoryLocalTemporaryDirectory(copy.root);
  }
});

const FAMILY_KERNEL = "src/architecture-module-decisions/src/kernel.ts";
const FAMILY_EXTENSIONS = "src/architecture-module-decisions/src/extensions.ts";
const FAMILY_PATHS_EXPORT = "ARCHITECTURE_MODULE_DECISION_PATHS";
const FAMILY_GLOBAL = { directory: "src/", realm: "shared", layer: "domain", owner: "global-family-owner" } as const;

function familyInvalid(error: unknown): error is Error & { code: "architecture_modules_invalid" } {
  return error instanceof Error && (error as { code?: string }).code === "architecture_modules_invalid";
}

function familyFixture(decisions: ArchitectureModuleDecisions = { defaults: [], entries: [] }, leafPaths: readonly string[] = []): readonly ArchitectureModuleDecisionText[] {
  return architectureModuleDecisionFamilyTexts({ decisions, leafPaths });
}

function familyText(sources: readonly ArchitectureModuleDecisionText[], path: string): string {
  const source = sources.find((item) => item.path === path);
  assert.ok(source, `fixture has no ${path}`);
  return source.text;
}

function familyChange(sources: readonly ArchitectureModuleDecisionText[], path: string, change: (text: string) => string): readonly ArchitectureModuleDecisionText[] {
  assert.ok(sources.some((source) => source.path === path));
  return sources.map((source) => source.path === path ? { ...source, text: change(source.text) } : source);
}

function familyInsert(text: string, kind: "defaults" | "entries", row: string): string {
  const marker = kind === "defaults"
    ? "export const ARCHITECTURE_DIRECTORY_DEFAULTS: readonly ArchitectureDirectoryDefault[] = [\n"
    : "export const ARCHITECTURE_MODULES: readonly ArchitectureModuleEntry[] = [\n";
  assert.equal(text.split(marker).length, 2, "canonical fixture has exactly one selected array");
  return text.replace(marker, `${marker}  ${row},\n`);
}

test("ModuleRegistrar family: real legacy decisions retain exact bytes and a loaded legacy namespace stays central-only", () => {
  const legacy = architectureModulesText(DECISIONS);
  const sources = [{ path: ARCHITECTURE_MODULES_PATH, text: legacy }];
  const family = readArchitectureModuleDecisionFamily(sources);
  assert.deepEqual(family.decisions, readArchitectureModuleDecisions(legacy));
  assert.deepEqual(family.leafPaths, []);
  assert.deepEqual(architectureModuleDecisionFamilyTexts(family), sources);
  assert.deepEqual(architectureModuleDecisionPaths({ ARCHITECTURE_DIRECTORY_DEFAULTS, ARCHITECTURE_MODULES }), [ARCHITECTURE_MODULES_PATH]);
  const plain = "export const ARCHITECTURE_DIRECTORY_DEFAULTS = [];\nexport const ARCHITECTURE_MODULES = [];\n";
  assert.equal(architectureModuleDecisionFamilyTexts(readArchitectureModuleDecisionFamily([{ path: ARCHITECTURE_MODULES_PATH, text: plain }]))[0]!.text,
    architectureModulesText(readArchitectureModuleDecisions(plain)), "safe array-only legacy fixtures still canonicalize through the legacy writer");
});

test("ModuleRegistrar family: all global defaults normalize both domains, and raw duplicates refuse before derived rows disappear", () => {
  const extensionDefault = { directory: "src/extensions/", realm: "runtime", layer: "domain", owner: "extension-family-owner" } as const;
  const decisions = { defaults: [FAMILY_GLOBAL, extensionDefault], entries: [
    { path: "src/kernel/plain.ts", owner: FAMILY_GLOBAL.owner, realm: FAMILY_GLOBAL.realm, layer: FAMILY_GLOBAL.layer },
    { path: "src/kernel/chosen.ts", owner: "kernel-family-special" },
    { path: "src/extensions/entry.ts", owner: extensionDefault.owner, realm: extensionDefault.realm, layer: extensionDefault.layer, compositionRoot: true },
  ] };
  const sources = familyFixture(decisions, [FAMILY_KERNEL, FAMILY_EXTENSIONS]);
  const family = readArchitectureModuleDecisionFamily(sources);
  assert.equal(family.decisions.entries.some((entry) => entry.path === "src/kernel/plain.ts"), false, "the leaf inherits a default written only in the central file");
  assert.deepEqual(family.decisions.entries.find((entry) => entry.path === "src/extensions/entry.ts"), { path: "src/extensions/entry.ts", compositionRoot: true });
  const redundant = { path: "src/kernel/plain.ts", owner: FAMILY_GLOBAL.owner };
  assert.throws(() => familyFixture({ defaults: [FAMILY_GLOBAL], entries: [redundant, redundant] }, [FAMILY_KERNEL]),
    (error: unknown) => familyInvalid(error) && /two lines decide the path/u.test(error.message));
  const duplicateAcrossFiles = familyChange(sources, ARCHITECTURE_MODULES_PATH, (text) => familyInsert(text, "entries", '{ path: "src/kernel/chosen.ts", owner: "kernel-family-special" }'));
  assert.throws(() => readArchitectureModuleDecisionFamily(duplicateAcrossFiles),
    (error: unknown) => familyInvalid(error) && /two lines decide the path/u.test(error.message), "global duplicates are seen before active-root ownership or map construction");
  const defaultAcrossFiles = familyChange(sources, ARCHITECTURE_MODULES_PATH, (text) => familyInsert(text, "defaults", '{ directory: "src/extensions/", realm: "runtime", layer: "domain", owner: "extension-family-owner" }'));
  assert.throws(() => readArchitectureModuleDecisionFamily(defaultAcrossFiles),
    (error: unknown) => familyInvalid(error) && /two lines decide the folder/u.test(error.message));
});

test("ModuleRegistrar family: an active leaf owns the whole bucket, including redundant root rows and foreign leaf rows", () => {
  const sources = familyFixture({ defaults: [FAMILY_GLOBAL], entries: [{ path: "src/kernel/chosen.ts", owner: "decided" }] }, [FAMILY_KERNEL, FAMILY_EXTENSIONS]);
  assert.doesNotThrow(() => readArchitectureModuleDecisionFamily(sources));
  const oldRoot = familyChange(sources, ARCHITECTURE_MODULES_PATH, (text) => familyInsert(text, "entries", '{ path: "src/kernel/legacy.ts", owner: "global-family-owner" }'));
  assert.throws(() => readArchitectureModuleDecisionFamily(oldRoot), familyInvalid, "even a root row the global defaults would erase has no authority in an active bucket");
  const wrongLeaf = familyChange(sources, FAMILY_EXTENSIONS, (text) => familyInsert(text, "entries", '{ path: "src/kernel/foreign.ts", owner: "global-family-owner" }'));
  assert.throws(() => readArchitectureModuleDecisionFamily(wrongLeaf), familyInvalid, "matching global values do not make the foreign bucket eligible");
  assert.throws(() => readArchitectureModuleDecisionFamily([...sources, sources.find((source) => source.path === FAMILY_KERNEL)!]), familyInvalid, "duplicate physical names cannot be hidden in a map");
});

test("ModuleRegistrar family: a canonical empty physical leaf is pending, then one canonical render migrates its entire bucket and keeps it when empty", () => {
  const decisions = { defaults: [FAMILY_GLOBAL, { directory: "src/kernel/", realm: "shared", layer: "domain", owner: "kernel-family-owner" } as const], entries: [
    { path: "src/kernel/chosen.ts", owner: "kernel-family-special" }, { path: "src/extensions/kept.ts", owner: "other-family-special" },
  ] };
  const legacyText = architectureModulesText(decisions);
  const emptyLeaf = familyFixture({ defaults: [], entries: [] }, [FAMILY_KERNEL]).find((source) => source.path === FAMILY_KERNEL)!;
  const pending = readArchitectureModuleDecisionFamily([{ path: ARCHITECTURE_MODULES_PATH, text: legacyText }, emptyLeaf]);
  assert.deepEqual(pending.decisions, readArchitectureModuleDecisions(legacyText), "pending does not steal current central rows");
  const active = architectureModuleDecisionFamilyTexts(pending);
  const reparsed = readArchitectureModuleDecisionFamily(active);
  assert.deepEqual(reparsed.decisions.entries.map((entry) => entry.path), ["src/extensions/kept.ts", "src/kernel/chosen.ts"]);
  assert.deepEqual(readArchitectureModuleDecisions(familyText(active, FAMILY_KERNEL)).entries, [{ path: "src/kernel/chosen.ts", owner: "kernel-family-special" }]);
  assert.deepEqual(architectureModuleDecisionFamilyTexts(reparsed), active);
  const emptied = architectureModuleDecisionFamilyTexts({ ...reparsed, decisions: {
    defaults: reparsed.decisions.defaults.filter((entry) => !entry.directory.startsWith("src/kernel/")),
    entries: reparsed.decisions.entries.filter((entry) => !entry.path.startsWith("src/kernel/")),
  } });
  assert.deepEqual(readArchitectureModuleDecisions(familyText(emptied, FAMILY_KERNEL)), { defaults: [], entries: [] });
  assert.deepEqual(readArchitectureModuleDecisionFamily(emptied).leafPaths, [FAMILY_KERNEL]);
  assert.deepEqual(architectureModuleDecisionFamilyTexts(readArchitectureModuleDecisionFamily(emptied)), emptied, "an active empty leaf remains imported/spread and byte-stable");
  const loadedLegacy = { ARCHITECTURE_DIRECTORY_DEFAULTS: [], ARCHITECTURE_MODULES: [] };
  assert.deepEqual(architectureModuleDecisionPaths(loadedLegacy), [ARCHITECTURE_MODULES_PATH], "an already loaded namespace is not fresh-disk evidence");
  assert.ok(active.some((source) => source.path === FAMILY_KERNEL), "the fresh family write plan includes the newly activated file");
});

test("ModuleRegistrar family: static arrays interleave root literals and domain intervals without runtime sorting", () => {
  const leaf = "src/architecture-module-decisions/src/a.ts";
  const sources = familyFixture({ defaults: [FAMILY_GLOBAL], entries: [
    { path: "src/a0.ts", owner: "decided" }, { path: "src/a/inside.ts", owner: "decided" }, { path: "src/a.ts", owner: "decided" },
  ] }, [leaf]);
  assert.deepEqual(readArchitectureModuleDecisionFamily(sources).decisions.entries.map((entry) => entry.path), ["src/a.ts", "src/a/inside.ts", "src/a0.ts"]);
  const root = familyText(sources, ARCHITECTURE_MODULES_PATH);
  assert.doesNotMatch(root, /\.(?:sort|toSorted|flat|flatMap|map)\s*\(/u);
  const projection = root.slice(root.indexOf(`export const ${FAMILY_PATHS_EXPORT}`));
  assert.ok(projection.indexOf("...") < projection.indexOf(JSON.stringify(ARCHITECTURE_MODULES_PATH)), "physical leaf filenames sort before the central filename");
  const scriptLeaf = "src/architecture-module-decisions/scripts/kernel.ts";
  const routed = familyFixture({ defaults: [FAMILY_GLOBAL, { directory: "scripts/", realm: "builder", layer: "verification", owner: "scripts-default" }], entries: [
    { path: "scripts/kernel/example.ts", owner: "scripts-decided" }, { path: "src/kernel/example.ts", owner: "src-decided" },
  ] }, [scriptLeaf, FAMILY_KERNEL]);
  assert.deepEqual(readArchitectureModuleDecisions(familyText(routed, scriptLeaf)).entries, [{ path: "scripts/kernel/example.ts", owner: "scripts-decided" }]);
  assert.deepEqual(readArchitectureModuleDecisions(familyText(routed, FAMILY_KERNEL)).entries, [{ path: "src/kernel/example.ts", owner: "src-decided" }], "the same first subfolder under a different source root has a distinct owner");
});

test("ModuleRegistrar family: malformed namespace aliases, executable syntax and present bad projections refuse even with only the root", () => {
  const clean = familyFixture();
  assert.doesNotThrow(() => readArchitectureModuleDecisionFamily(clean));
  for (const prepend of [
    'import * as missing from "../src/architecture-module-decisions/src/kernel.ts";\n',
    'import * as missing from "./architecture-module-decisions/src/kernel.ts";\n',
    'throw new Error("must not evaluate named source");\n',
    '"unexpected directive";\n',
  ]) assert.throws(() => readArchitectureModuleDecisionFamily(familyChange(clean, ARCHITECTURE_MODULES_PATH, (text) => `${prepend}${text}`)), familyInvalid, prepend);
  for (const value of ["undefined", '["wrong.ts"]', `[${JSON.stringify(ARCHITECTURE_MODULES_PATH)}, ${JSON.stringify(ARCHITECTURE_MODULES_PATH)}]`]) {
    assert.throws(() => readArchitectureModuleDecisionFamily(familyChange(clean, ARCHITECTURE_MODULES_PATH, (text) => `${text}\nexport const ${FAMILY_PATHS_EXPORT} = ${value};\n`)), familyInvalid, value);
  }
  for (const sources of [clean, familyFixture({ defaults: [], entries: [] }, [FAMILY_KERNEL])]) {
    assert.doesNotThrow(() => readArchitectureModuleDecisionFamily(sources), "the exact syntax-control baseline is valid");
    assert.throws(() => readArchitectureModuleDecisionFamily(familyChange(sources, ARCHITECTURE_MODULES_PATH, () => "export const = [")), familyInvalid, "syntax failures are typed in both zero-leaf and active families");
  }
  const active = familyFixture({ defaults: [], entries: [] }, [FAMILY_KERNEL]);
  assert.doesNotThrow(() => readArchitectureModuleDecisionFamily(active), "the exact missing-import and attributes baseline is valid");
  const missingText = active.filter((source) => source.path !== FAMILY_KERNEL);
  assert.throws(() => readArchitectureModuleDecisionFamily(missingText), familyInvalid);
  const namespaceImports = familyText(active, ARCHITECTURE_MODULES_PATH).split("\n").filter((line) => line.startsWith("import * as "));
  assert.equal(namespaceImports.length, 1, "the canonical one-leaf fixture has one namespace import");
  const namespaceImport = namespaceImports[0]!;
  assert.ok(namespaceImport.endsWith(";"), "the selected declaration includes its terminator");
  const attributes = familyChange(active, ARCHITECTURE_MODULES_PATH, (text) => text.replace(namespaceImport, `${namespaceImport.slice(0, -1)} with { type: "json" };`));
  assert.notEqual(familyText(attributes, ARCHITECTURE_MODULES_PATH), familyText(active, ARCHITECTURE_MODULES_PATH));
  assert.throws(() => readArchitectureModuleDecisionFamily(attributes), familyInvalid, "loading attributes are not a static TS decision import");
});

test("ModuleRegistrar family: physical names are URL-safe and census-visible, while unsupported legacy logical buckets remain central", () => {
  for (const folder of ["a#b", "a?b", "a%b", ".bucket", String.fromCharCode(0xd800)]) {
    const path = `src/${folder}/module.ts`, leaf = `src/architecture-module-decisions/src/${folder}.ts`;
    const sources = familyFixture({ defaults: [FAMILY_GLOBAL], entries: [{ path, owner: "legacy-decided" }] }, [FAMILY_KERNEL]);
    assert.ok(familyText(sources, ARCHITECTURE_MODULES_PATH).includes(`{ path: ${JSON.stringify(path)}, owner: "legacy-decided" }`), "the active facade retains the exact canonical authored row");
    assert.equal(readArchitectureModuleDecisions(familyText(sources, FAMILY_KERNEL)).entries.some((entry) => entry.path === path), false, "the active kernel leaf does not take an unsupported logical bucket");
    assert.throws(() => familyFixture({ defaults: [], entries: [] }, [leaf]), familyInvalid, JSON.stringify(folder));
    assert.ok(readArchitectureModuleDecisionFamily(sources).decisions.entries.some((entry) => entry.path === path), "an unsupported split does not erase the ordinary legacy decision");
  }
  const unicode = "例子-🐎";
  const unicodePath = `src/${unicode}/module.ts`, unicodeLeaf = `src/architecture-module-decisions/src/${unicode}.ts`;
  const unicodeSources = familyFixture({ defaults: [FAMILY_GLOBAL], entries: [{ path: unicodePath, owner: "unicode-decided" }] }, [unicodeLeaf]);
  assert.deepEqual(readArchitectureModuleDecisions(familyText(unicodeSources, unicodeLeaf)).entries, [{ path: unicodePath, owner: "unicode-decided" }], "valid Unicode pairs remain eligible for real leaf ownership");
  for (const bad of ["src/architecture-module-decisions/src/kernel.tsx", "src/architecture-module-decisions/src/kernel.js", "src/architecture-module-decisions/src/deep/kernel.ts"]) {
    let reads = 0;
    assert.throws(() => architectureModuleDecisionSources([ARCHITECTURE_MODULES_PATH, bad], () => { reads += 1; return familyText(familyFixture(), ARCHITECTURE_MODULES_PATH); }), familyInvalid, bad);
    assert.equal(reads, 0, "bad family names refuse before the supplied reader is invoked");
  }
  for (const bad of ["./src/architecture-modules.ts", "src//architecture-modules.ts", "src/../architecture-modules.ts"]) {
    assert.throws(() => readArchitectureModuleDecisionFamily([{ path: bad, text: familyText(familyFixture(), ARCHITECTURE_MODULES_PATH) }]), familyInvalid, bad);
  }
});

test("ModuleRegistrar family: constructible sparse rows, duplicate literal fields and holes receive typed refusals", () => {
  assert.doesNotThrow(() => readArchitectureModuleDecisionFamily(familyFixture({ defaults: [], entries: [] }, [FAMILY_KERNEL])));
  assert.throws(() => familyFixture({ defaults: Array<ArchitectureDirectoryDefault>(1), entries: [] }, [FAMILY_KERNEL]), familyInvalid);
  assert.throws(() => familyFixture({ defaults: [], entries: Array<ArchitectureModuleEntry>(1) }, [FAMILY_KERNEL]), familyInvalid);
  const clean = familyFixture();
  assert.doesNotThrow(() => readArchitectureModuleDecisionFamily(clean));
  for (const row of ['{ path: "src/a.ts", path: "src/b.ts", owner: "decided" }', ""]) {
    const changed = familyChange(clean, ARCHITECTURE_MODULES_PATH, (text) => familyInsert(text, "entries", row));
    assert.throws(() => readArchitectureModuleDecisionFamily(changed), familyInvalid, row || "array hole");
  }
});

test("ModuleRegistrar family: one collector selects family sources and namespace projections distinguish absent from invalid own exports", () => {
  const sources = familyFixture({ defaults: [], entries: [] }, [FAMILY_KERNEL]);
  assert.doesNotThrow(() => readArchitectureModuleDecisionFamily(sources));
  const read: string[] = [];
  const selected = architectureModuleDecisionSources([...sources.map((source) => source.path), "src/kernel/ordinary.ts"], (path) => {
    read.push(path);
    return sources.find((source) => source.path === path)?.text ?? null;
  });
  assert.deepEqual(selected, sources);
  assert.deepEqual(read, sources.map((source) => source.path));
  const declared = sources.map((source) => source.path), projected = architectureModuleDecisionPaths({ [FAMILY_PATHS_EXPORT]: declared });
  assert.deepEqual(projected, declared);
  assert.notEqual(projected, declared);
  declared.pop();
  assert.equal(projected.length, sources.length, "a consumer receives a copy, not the live export array");
  assert.deepEqual(architectureModuleDecisionPaths(Object.create({ [FAMILY_PATHS_EXPORT]: undefined })), [ARCHITECTURE_MODULES_PATH], "only own export presence changes the legacy rule");
  for (const value of [undefined, null, [], [ARCHITECTURE_MODULES_PATH, ARCHITECTURE_MODULES_PATH], ["src/not-a-leaf.ts", ARCHITECTURE_MODULES_PATH]]) {
    assert.throws(() => architectureModuleDecisionPaths({ [FAMILY_PATHS_EXPORT]: value }), familyInvalid);
  }
  let getters = 0;
  assert.throws(() => architectureModuleDecisionPaths(Object.defineProperty({}, FAMILY_PATHS_EXPORT, { get: () => { getters += 1; return []; } })), familyInvalid);
  assert.equal(getters, 0, "a namespace accessor is not evaluated");
  const wrongSelf = familyChange(sources, FAMILY_KERNEL, (text) => text.replace(JSON.stringify(FAMILY_KERNEL), JSON.stringify(FAMILY_EXTENSIONS)));
  assert.throws(() => readArchitectureModuleDecisionFamily(wrongSelf), familyInvalid);
});

function assertInitialDecisionReadWindow(leafPaths: readonly string[]): void {
  const directory = createTempDir("registrar-family-initial-read-");
  try {
    const fixtures = [leafPaths].map((leafPaths, index) => {
      const root = join(directory, String(index));
      const sources = familyFixture({ defaults: [FAMILY_GLOBAL], entries: [] }, leafPaths);
      const replacement = familyText(familyFixture({ defaults: [{ ...FAMILY_GLOBAL, owner: "authored-during-initial-read" }], entries: [] }, leafPaths), ARCHITECTURE_MODULES_PATH);
      for (const source of sources) {
        mkdirSync(join(root, source.path, ".."), { recursive: true });
        writeFileSync(join(root, source.path), source.text);
      }
      writeFileSync(join(root, "src", "main.ts"), "if (import.meta.url === process.argv[1]) {}\n");
      const before = generateModuleRegistrarReport(root);
      assert.equal(before.entriesCurrent, true);
      assert.deepEqual(before.drift, [{ path: "src/main.ts", compositionRoot: true }], "the valid baseline would need a write after reading decisions");
      return { root, sources, replacement };
    });
    const script = [
      'import fs from "node:fs";',
      'import { join } from "node:path";',
      'import { syncBuiltinESMExports } from "node:module";',
      `const { generateModuleRegistrarReport } = await import(${JSON.stringify(new URL("../../src/workflow/module-registrar.ts", import.meta.url).href)});`,
      `const fixtures = ${JSON.stringify(fixtures.map(({ root, replacement }) => ({ root, replacement })))};`,
      `const decisionsPath = ${JSON.stringify(ARCHITECTURE_MODULES_PATH)};`,
      'const results = fixtures.map(({ root, replacement }) => {',
      '  const target = join(root, decisionsPath), read = fs.readFileSync; let fired = false, errorCode = null;',
      '  fs.readFileSync = (path, ...rest) => {',
      '    const value = read(path, ...rest);',
      '    if (!fired && path === target) { fired = true; fs.writeFileSync(target, replacement); }',
      '    return value;',
      '  };',
      '  syncBuiltinESMExports();',
      '  try { generateModuleRegistrarReport(root, { write: true }); }',
      '  catch (error) { errorCode = error.code ?? null; }',
      '  finally { fs.readFileSync = read; syncBuiltinESMExports(); }',
      '  return { fired, errorCode, preserved: read(target, "utf8") === replacement };',
      '});',
      'console.log(JSON.stringify(results));',
    ].join("\n");
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout.trim().split("\n").at(-1)!), [
      { fired: true, errorCode: "architecture_modules_changed", preserved: true },
    ]);
    for (const fixture of fixtures) {
      assert.equal(readFileSync(join(fixture.root, ARCHITECTURE_MODULES_PATH), "utf8"), fixture.replacement);
      for (const source of fixture.sources) if (source.path !== ARCHITECTURE_MODULES_PATH) {
        assert.equal(readFileSync(join(fixture.root, source.path), "utf8"), source.text, "a refused read window must not rewrite another family member");
      }
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

test("ModuleRegistrar family: an authored edit during the initial legacy decisions read is refused and preserved", () => {
  assertInitialDecisionReadWindow([]);
});

test("ModuleRegistrar family: an authored edit during the initial active-family decisions read is refused and preserved", () => {
  assertInitialDecisionReadWindow([FAMILY_KERNEL, FAMILY_EXTENSIONS]);
});

function writeRegistrarFixture(root: string, sources: readonly ArchitectureModuleDecisionText[]): void {
  for (const source of sources) {
    const path = join(root, source.path);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, source.text);
  }
}

function diskRegistrarFamily(root: string): readonly ArchitectureModuleDecisionText[] {
  return architectureModuleDecisionSources(architectureSourcePaths(root), (path) => readFileSync(join(root, path), "utf8"));
}

function registrarSourceSnapshot(root: string): ReadonlyMap<string, Readonly<{ text: string; mode: number }>> {
  return new Map(architectureSourcePaths(root).map((path) => [path, {
    text: readFileSync(join(root, path), "utf8"), mode: statSync(join(root, path)).mode & 0o7777,
  }]));
}

function changedRegistrarSources(before: ReturnType<typeof registrarSourceSnapshot>, after: ReturnType<typeof registrarSourceSnapshot>): readonly string[] {
  return [...new Set([...before.keys(), ...after.keys()])]
    .filter((path) => before.get(path)?.text !== after.get(path)?.text || before.get(path)?.mode !== after.get(path)?.mode).toSorted();
}

test("ModuleRegistrar rooted integration: pending activation, root routing, deletion to an empty active leaf, and idempotence use the real writer", () => {
  const root = createTempDir("registrar-family-activation-");
  try {
    const decisions = { defaults: [FAMILY_GLOBAL], entries: [
      { path: "src/kernel/chosen.ts", owner: "kernel-decision" },
      { path: "src/kernel/gone.ts", owner: "gone-decision" },
      { path: "src/extensions/chosen.ts", owner: "extensions-decision" },
      { path: "src/flat.ts", owner: "root-decision" },
    ] };
    const empty = familyFixture({ defaults: [], entries: [] }, [FAMILY_KERNEL, FAMILY_EXTENSIONS]);
    writeRegistrarFixture(root, [
      ...familyFixture(decisions), ...empty.filter((source) => source.path !== ARCHITECTURE_MODULES_PATH),
      { path: "src/kernel/chosen.ts", text: "export const chosen = 1;\n" },
      { path: "src/extensions/chosen.ts", text: "if (import.meta.url === process.argv[1]) {}\n" },
      { path: "src/flat.ts", text: "if (import.meta.url === process.argv[1]) {}\n" },
    ]);
    const initial = registrarSourceSnapshot(root);
    assert.equal(existsSync(join(root, ".bridlewise")), false);
    const pending = generateModuleRegistrarReport(root);
    assert.equal(pending.entriesCurrent, false, "an existing empty leaf requests a complete bucket migration");
    assert.equal(pending.postWrite, null);
    assert.equal(existsSync(join(root, ".bridlewise")), false, "readonly registration creates no journal or recovery state");
    assert.deepEqual(registrarSourceSnapshot(root), initial);
    const activated = generateModuleRegistrarReport(root, { write: true });
    assert.deepEqual(activated.postWrite, { removedModules: 1, markedModules: 2, clean: true });
    const sources = diskRegistrarFamily(root), family = readArchitectureModuleDecisionFamily(sources);
    assert.deepEqual(family.leafPaths, [FAMILY_EXTENSIONS, FAMILY_KERNEL]);
    assert.deepEqual(sources, architectureModuleDecisionFamilyTexts(family));
    assert.deepEqual(changedRegistrarSources(initial, registrarSourceSnapshot(root)), [FAMILY_EXTENSIONS, FAMILY_KERNEL, ARCHITECTURE_MODULES_PATH]);
    assert.equal(readArchitectureModuleDecisions(familyText(sources, FAMILY_KERNEL)).entries.find((entry) => entry.path === "src/kernel/chosen.ts")?.owner, "kernel-decision");
    assert.equal(readArchitectureModuleDecisions(familyText(sources, FAMILY_EXTENSIONS)).entries.find((entry) => entry.path === "src/extensions/chosen.ts")?.compositionRoot, true);
    assert.ok(familyText(sources, ARCHITECTURE_MODULES_PATH).includes('path: "src/flat.ts"'));
    assert.equal(familyText(sources, FAMILY_KERNEL).includes('path: "src/flat.ts"'), false);
    assert.equal(repositoryArchitectureManifest(root).modules.find((module) => module.path === "src/kernel/chosen.ts")?.owner, "kernel-decision", "the rooted manifest consumes the actual leaf decisions");
    const stable = registrarSourceSnapshot(root);
    assert.deepEqual(generateModuleRegistrarReport(root, { write: true }).postWrite, { removedModules: 0, markedModules: 0, clean: true });
    assert.deepEqual(registrarSourceSnapshot(root), stable);
    rmSync(join(root, "src/kernel/chosen.ts"));
    assert.deepEqual(generateModuleRegistrarReport(root, { write: true }).postWrite, { removedModules: 1, markedModules: 0, clean: true });
    const afterDeletion = diskRegistrarFamily(root), emptyKernel = readArchitectureModuleDecisions(familyText(afterDeletion, FAMILY_KERNEL));
    assert.deepEqual(emptyKernel.entries, []);
    assert.deepEqual(readArchitectureModuleDecisionFamily(afterDeletion).leafPaths, [FAMILY_EXTENSIONS, FAMILY_KERNEL], "an empty active leaf retains physical ownership and its facade import");
    assert.equal(familyText(afterDeletion, ARCHITECTURE_MODULES_PATH), familyText(sources, ARCHITECTURE_MODULES_PATH));
    assert.equal(familyText(afterDeletion, FAMILY_EXTENSIONS), familyText(sources, FAMILY_EXTENSIONS));
    const deletedStable = registrarSourceSnapshot(root);
    assert.equal(generateModuleRegistrarReport(root, { write: true }).postWrite?.clean, true);
    assert.deepEqual(registrarSourceSnapshot(root), deletedStable);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ModuleRegistrar rooted integration: independent activated-domain edits change only their own files and merge through native Git", () => {
  const directory = createTempDir("registrar-family-pair-");
  try {
    const baseRoot = join(directory, "base"), one = join(directory, "one"), two = join(directory, "two"), mergedRoot = join(directory, "merged");
    const decisions = { defaults: [FAMILY_GLOBAL], entries: [
      { path: "src/kernel/chosen.ts", owner: "kernel-decision" },
      { path: "src/extensions/chosen.ts", owner: "extensions-decision" },
      { path: "src/flat.ts", owner: "root-decision" },
    ] };
    const initial = [
      ...familyFixture(decisions, [FAMILY_KERNEL, FAMILY_EXTENSIONS]),
      ...["src/kernel/chosen.ts", "src/extensions/chosen.ts", "src/flat.ts"].map((path) => ({ path, text: "export const chosen = 1;\n" })),
    ];
    for (const root of [baseRoot, one, two]) writeRegistrarFixture(root, initial);
    const base = registrarSourceSnapshot(baseRoot);
    const kernelNew = "src/kernel/new-entry.ts", extensionsNew = "src/extensions/new-entry.ts";
    writeFileSync(join(one, FAMILY_KERNEL), familyText(initial, FAMILY_KERNEL).replace('"kernel-decision"', '"kernel-edited-owner"'));
    writeFileSync(join(one, kernelNew), "if (import.meta.url === process.argv[1]) {}\n");
    writeFileSync(join(two, FAMILY_EXTENSIONS), familyText(initial, FAMILY_EXTENSIONS).replace('"extensions-decision"', '"extensions-edited-owner"'));
    writeFileSync(join(two, extensionsNew), "if (import.meta.url === process.argv[1]) {}\n");
    assert.equal(generateModuleRegistrarReport(one, { write: true }).postWrite?.clean, true);
    assert.equal(generateModuleRegistrarReport(two, { write: true }).postWrite?.clean, true);
    const ours = registrarSourceSnapshot(one), theirs = registrarSourceSnapshot(two);
    assert.deepEqual(changedRegistrarSources(base, ours), [FAMILY_KERNEL, kernelNew]);
    assert.deepEqual(changedRegistrarSources(base, theirs), [FAMILY_EXTENSIONS, extensionsNew]);
    const merged: ArchitectureModuleDecisionText[] = [];
    for (const [index, path] of [...new Set([...base.keys(), ...ours.keys(), ...theirs.keys()])].toSorted().entries()) {
      const scratch = ["ours", "base", "theirs"].map((side) => join(directory, `merge-${index}-${side}`));
      writeFileSync(scratch[0]!, ours.get(path)?.text ?? "");
      writeFileSync(scratch[1]!, base.get(path)?.text ?? "");
      writeFileSync(scratch[2]!, theirs.get(path)?.text ?? "");
      const native = spawnSync("git", ["merge-file", "-p", "--quiet", ...scratch], { cwd: directory, encoding: "utf8" });
      assert.equal(native.status, 0, `native three-way merge of ${path}: ${native.stderr}`);
      merged.push({ path, text: native.stdout });
    }
    writeRegistrarFixture(mergedRoot, merged);
    const before = registrarSourceSnapshot(mergedRoot);
    const report = generateModuleRegistrarReport(mergedRoot, { write: true });
    assert.equal(report.entriesCurrent, true);
    assert.deepEqual(report.drift, []);
    assert.deepEqual(report.postWrite, { removedModules: 0, markedModules: 0, clean: true });
    assert.deepEqual(registrarSourceSnapshot(mergedRoot), before, "the actual merged candidate is already in canonical form");
    const family = readArchitectureModuleDecisionFamily(diskRegistrarFamily(mergedRoot));
    assert.equal(family.decisions.entries.find((entry) => entry.path === "src/kernel/chosen.ts")?.owner, "kernel-edited-owner");
    assert.equal(family.decisions.entries.find((entry) => entry.path === "src/extensions/chosen.ts")?.owner, "extensions-edited-owner");
    for (const path of [kernelNew, extensionsNew]) assert.equal(family.decisions.entries.find((entry) => entry.path === path)?.compositionRoot, true);
    assert.equal(familyText(diskRegistrarFamily(mergedRoot), ARCHITECTURE_MODULES_PATH), familyText(initial, ARCHITECTURE_MODULES_PATH));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("ModuleRegistrar rooted integration: a cached legacy namespace does not hide activation outputs and the real static facade stays globally ordered", () => {
  const root = createTempDir("registrar-family-cached-namespace-");
  try {
    const decisions = { defaults: [FAMILY_GLOBAL], entries: [
      { path: "src/a.ts", owner: "a-decision" }, { path: "src/kernel/z.ts", owner: "kernel-decision" },
      { path: "src/m.ts", owner: "m-decision" }, { path: "src/extensions/z.ts", owner: "extensions-decision" },
      { path: "src/z.ts", owner: "z-decision" },
    ] };
    writeRegistrarFixture(root, [
      ...familyFixture(decisions),
      ...familyFixture({ defaults: [], entries: [] }, [FAMILY_KERNEL, FAMILY_EXTENSIONS]).filter((source) => source.path !== ARCHITECTURE_MODULES_PATH),
      ...decisions.entries.map(({ path }) => ({ path, text: "export const value = 1;\n" })),
    ]);
    const script = [
      'import assert from "node:assert/strict";', 'import fs from "node:fs";',
      'import { join } from "node:path";', 'import { pathToFileURL } from "node:url";',
      `const { generateModuleRegistrarReport } = await import(${JSON.stringify(new URL("../../src/workflow/module-registrar.ts", import.meta.url).href)});`,
      `const api = await import(${JSON.stringify(new URL("../../src/workflow/architecture-module-entries.ts", import.meta.url).href)});`,
      `const { architectureSourcePaths } = await import(${JSON.stringify(new URL("../../scripts/verification/architecture.ts", import.meta.url).href)});`,
      `const root = ${JSON.stringify(root)}, central = ${JSON.stringify(ARCHITECTURE_MODULES_PATH)};`,
      'const url = pathToFileURL(join(root, central)).href, loaded = await import(url);',
      'assert.deepEqual(api.architectureModuleDecisionPaths(loaded), [central]);',
      'assert.equal(generateModuleRegistrarReport(root, { write: true }).postWrite.clean, true);',
      'const sources = api.architectureModuleDecisionSources(architectureSourcePaths(root), (path) => fs.readFileSync(join(root, path), "utf8"));',
      'const family = api.readArchitectureModuleDecisionFamily(sources);',
      'const freshPlan = api.architectureModuleDecisionFamilyTexts(family);',
      'assert.deepEqual(api.architectureModuleDecisionPaths(loaded), [central], "ESM namespace remains cached after registration");',
      'assert.equal(freshPlan.length, 3, "the actual rooted plan knows every newly activated output");',
      'const active = await import(url + "?activated-family");',
      'assert.deepEqual(active.ARCHITECTURE_MODULES, family.decisions.entries);',
      'assert.deepEqual(active.ARCHITECTURE_DIRECTORY_DEFAULTS, family.decisions.defaults);',
      'assert.deepEqual(active.ARCHITECTURE_MODULES.map((entry) => entry.path), family.decisions.entries.map((entry) => entry.path).toSorted());',
      'assert.deepEqual(api.architectureModuleDecisionPaths(active).toSorted(), freshPlan.map((source) => source.path).toSorted());',
      'console.log(JSON.stringify({ members: freshPlan.length, entries: active.ARCHITECTURE_MODULES.length }));',
    ].join("\n");
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout.trim().split("\n").at(-1)!), { members: 3, entries: 5 });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function interruptRegistrarAtRename(root: string, target: string): void {
  const script = [
    'import fs from "node:fs";', 'import { join } from "node:path";', 'import { syncBuiltinESMExports } from "node:module";',
    `const { generateModuleRegistrarReport } = await import(${JSON.stringify(new URL("../../src/workflow/module-registrar.ts", import.meta.url).href)});`,
    `const root = ${JSON.stringify(root)}, target = join(root, ${JSON.stringify(target)});`,
    'const rename = fs.renameSync;',
    'fs.renameSync = (from, to) => {',
    '  const result = rename(from, to);',
    '  if (to === target && String(from).endsWith(".next")) process.exit(78);',
    '  return result;',
    '};',
    'syncBuiltinESMExports();',
    'generateModuleRegistrarReport(root, { write: true });',
    'process.exitCode = 79;',
  ].join("\n");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(child.status, 78, `the real transaction must reach the selected interruption phase: ${child.stderr}`);
}

function assertRegistrarJournalRecovery(afterFacade: boolean): void {
  const root = createTempDir("registrar-family-journal-recovery-");
  try {
    const decisions = { defaults: [FAMILY_GLOBAL], entries: [
      { path: "src/kernel/chosen.ts", owner: "kernel-decision" },
      { path: "src/extensions/chosen.ts", owner: "extensions-decision" },
    ] };
    writeRegistrarFixture(root, [
      ...familyFixture(decisions),
      ...familyFixture({ defaults: [], entries: [] }, [FAMILY_KERNEL, FAMILY_EXTENSIONS]).filter((source) => source.path !== ARCHITECTURE_MODULES_PATH),
      ...decisions.entries.map(({ path }) => ({ path, text: "export const value = 1;\n" })),
    ]);
    const before = registrarSourceSnapshot(root);
    const target = afterFacade ? ARCHITECTURE_MODULES_PATH : FAMILY_EXTENSIONS;
    interruptRegistrarAtRename(root, target);
    assert.deepEqual(changedRegistrarSources(before, registrarSourceSnapshot(root)), afterFacade
      ? [FAMILY_EXTENSIONS, FAMILY_KERNEL, ARCHITECTURE_MODULES_PATH] : [FAMILY_EXTENSIONS]);
    const pending = journalsUnder(root);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.state, "abandoned");
    const partial = registrarSourceSnapshot(root);
    if (afterFacade) {
      const readonly = generateModuleRegistrarReport(root);
      assert.equal(readonly.entriesCurrent, true, "the complete next bytes can already be canonical while durability remains pending");
      assert.equal(readonly.postWrite, null);
    } else {
      assert.throws(() => generateModuleRegistrarReport(root), familyInvalid, "readonly mode does not recover a mixed pending family");
    }
    assert.deepEqual(registrarSourceSnapshot(root), partial);
    assert.deepEqual(journalsUnder(root), pending, "readonly mode leaves the actual abandoned journal untouched");
    assert.equal(recoverJournaledCommit(root, pending[0]!.name), "rolled-back");
    assert.deepEqual(registrarSourceSnapshot(root), before, "canonical recovery restores every preimage and its permissions");
    assert.deepEqual(journalsUnder(root), []);
    assert.deepEqual(generateModuleRegistrarReport(root, { write: true }).postWrite, { removedModules: 0, markedModules: 0, clean: true });
    const stable = registrarSourceSnapshot(root);
    assert.equal(generateModuleRegistrarReport(root).entriesCurrent, true);
    assert.equal(generateModuleRegistrarReport(root, { write: true }).postWrite?.clean, true);
    assert.deepEqual(registrarSourceSnapshot(root), stable);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("ModuleRegistrar rooted integration: an interruption after the first leaf preserves recoverable preimages before the facade", () => {
  assertRegistrarJournalRecovery(false);
});

test("ModuleRegistrar rooted integration: an interruption after the facade remains pending and restores the complete family", () => {
  assertRegistrarJournalRecovery(true);
});

test("ModuleRegistrar rooted integration: write-start recovery refuses an intervening authored edit and preserves the journal", () => {
  const root = createTempDir("registrar-family-recovery-conflict-");
  try {
    const decisions = { defaults: [FAMILY_GLOBAL], entries: [
      { path: "src/kernel/chosen.ts", owner: "kernel-decision" },
      { path: "src/extensions/chosen.ts", owner: "extensions-decision" },
    ] };
    writeRegistrarFixture(root, [
      ...familyFixture(decisions),
      ...familyFixture({ defaults: [], entries: [] }, [FAMILY_KERNEL, FAMILY_EXTENSIONS]).filter((source) => source.path !== ARCHITECTURE_MODULES_PATH),
      ...decisions.entries.map(({ path }) => ({ path, text: "export const value = 1;\n" })),
    ]);
    interruptRegistrarAtRename(root, FAMILY_EXTENSIONS);
    const pending = journalsUnder(root);
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.state, "abandoned");
    const target = join(root, FAMILY_EXTENSIONS), previous = readFileSync(target, "utf8");
    const authored = previous.replace('"extensions-decision"', '"intervening-authored-owner"');
    assert.notEqual(authored, previous, "the planted authored value differs from the transaction's next bytes");
    assert.doesNotThrow(() => readArchitectureModuleDecisions(authored));
    writeFileSync(target, authored);
    const before = registrarSourceSnapshot(root), journal = journalPathFor(root, pending[0]!.name);
    const journalBytes = readFileSync(journal), journalMode = statSync(journal).mode & 0o7777;
    assert.throws(() => generateModuleRegistrarReport(root, { write: true }), (error: unknown) =>
      error instanceof Error && (error as { code?: string }).code === "journaled_commit_failed" &&
      error.message.includes(FAMILY_EXTENSIONS) && error.message.includes("neither its base nor its next"),
    "the actual registrar must start with the canonical recovery owner, which refuses a conflicting authored target");
    assert.deepEqual(registrarSourceSnapshot(root), before, "no target is guessed back over the intervening authored edit");
    assert.deepEqual(readFileSync(journal), journalBytes);
    assert.equal(statSync(journal).mode & 0o7777, journalMode);
    assert.deepEqual(journalsUnder(root), pending);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ModuleRegistrar rooted integration: the existing esbuild owner preserves native and materialized static namespace paths", () => {
  const directory = createTempDir("registrar-family-static-bundle-");
  try {
    const decisions = { defaults: [FAMILY_GLOBAL], entries: [
      { path: "src/kernel/chosen.ts", owner: "kernel-decision" },
      { path: "src/extensions/chosen.ts", owner: "extensions-decision" },
    ] };
    const variants = [[], [FAMILY_KERNEL, FAMILY_EXTENSIONS]].map((leafPaths, index) => {
      const root = join(directory, String(index)), sources = familyFixture(decisions, leafPaths);
      assert.doesNotThrow(() => readArchitectureModuleDecisionFamily(sources));
      writeRegistrarFixture(root, [...sources, {
        path: "src/bundle-entry.ts", text: 'import * as decisions from "./architecture-modules.ts";\nexport { decisions };\n',
      }]);
      return { root, paths: sources.map((source) => source.path).toSorted() };
    });
    const script = [
      'import assert from "node:assert/strict";', 'import fs from "node:fs";',
      'import { join } from "node:path";', 'import { pathToFileURL } from "node:url";',
      `const { buildBundleInMemory } = await import(${JSON.stringify(new URL("../../scripts/build-bundle.ts", import.meta.url).href)});`,
      `const api = await import(${JSON.stringify(new URL("../../src/workflow/architecture-module-entries.ts", import.meta.url).href)});`,
      `const variants = ${JSON.stringify(variants)}, central = ${JSON.stringify(ARCHITECTURE_MODULES_PATH)}, pathsExport = ${JSON.stringify(FAMILY_PATHS_EXPORT)};`,
      'const results = [];',
      'for (const { root, paths } of variants) {',
      '  const native = await import(pathToFileURL(join(root, central)).href);',
      '  assert.deepEqual(api.architectureModuleDecisionPaths(native).toSorted(), paths);',
      '  const built = await buildBundleInMemory(root), output = join(root, "namespace-bundle.mjs");',
      '  fs.writeFileSync(output, built.text);',
      '  const bundled = (await import(pathToFileURL(output).href)).decisions;',
      '  assert.deepEqual(api.architectureModuleDecisionPaths({ ...bundled }).toSorted(), paths, "trusted import materialization survives actual esbuild namespace lowering");',
      '  assert.deepEqual(bundled.ARCHITECTURE_MODULES, native.ARCHITECTURE_MODULES);',
      '  assert.deepEqual(bundled.ARCHITECTURE_DIRECTORY_DEFAULTS, native.ARCHITECTURE_DIRECTORY_DEFAULTS);',
      '  const own = Object.getOwnPropertyDescriptor(bundled, pathsExport);',
      '  if (own && !("value" in own)) {',
      '    assert.throws(() => api.architectureModuleDecisionPaths(bundled), (error) => error.code === "architecture_modules_invalid", "strict untrusted getter refusal remains intact");',
      '  } else { assert.deepEqual(api.architectureModuleDecisionPaths(bundled).toSorted(), paths); }',
      '  results.push(paths.length);',
      '}',
      'console.log(JSON.stringify(results));',
    ].join("\n");
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
    assert.equal(child.status, 0, child.stderr);
    assert.deepEqual(JSON.parse(child.stdout.trim().split("\n").at(-1)!), [1, 3]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("ModuleRegistrar rooted integration: invalid private candidate decisions remain structured S1 refusals", () => {
  const root = makeRuntimeCandidate();
  try {
    const sources = diskRegistrarFamily(root);
    const family = readArchitectureModuleDecisionFamily(sources);
    assert.deepEqual(architectureModuleDecisionFamilyTexts(family), sources, "the candidate starts with a canonical valid family");
    const baseline = verifyS1Structure(root);
    assert.equal(baseline.violations.includes("architecture-module-registration-drift"), false, "the valid private candidate has no family-refusal diagnostic");
    const entry = family.decisions.entries.find((row) => existsSync(join(root, row.path)));
    assert.ok(entry, "the candidate must carry an existing authored module decision");
    const ownerPlan = architectureModuleDecisionFamilyTexts({
      decisions: { defaults: family.decisions.defaults, entries: [entry] }, leafPaths: family.leafPaths,
    });
    const owners = ownerPlan.filter((source) => source.text.includes(`path: ${JSON.stringify(entry.path)}`));
    assert.equal(owners.length, 1, "the shared formatter identifies one physical owner of the surviving decision");
    const owner = sources.find((source) => source.path === owners[0]!.path);
    assert.ok(owner, "the planned owner is an actual validated family member");
    assert.ok(owner.text.includes(`path: ${JSON.stringify(entry.path)}`));
    const target = join(root, owner.path), original = readFileSync(target);
    const mutant = familyInsert(owner.text, "entries", JSON.stringify(entry));
    assert.notEqual(mutant, owner.text);
    writeFileSync(target, mutant);
    try {
      assert.throws(() => readArchitectureModuleDecisionFamily(diskRegistrarFamily(root)),
        (error: unknown) => familyInvalid(error) && /two lines decide the path/u.test(error.message),
        "the planted cause is a duplicate existing module path, not a syntax or bootstrap failure");
      let refused: ReturnType<typeof verifyS1Structure> | undefined;
      assert.doesNotThrow(() => { refused = verifyS1Structure(root); }, "S1 must return the duplicate-family refusal without a second graph-oracle parse");
      assert.ok(refused);
      assert.equal(refused.ok, false);
      assert.ok(refused.violations.includes("architecture-module-registration-drift"));
    } finally {
      writeFileSync(target, original);
    }
    assert.deepEqual(verifyS1Structure(root), baseline, "restoring the duplicate mutation restores the complete S1 control result");

    const unclassified = architectureModuleDecisionFamilyTexts({ decisions: { defaults: [], entries: [] }, leafPaths: family.leafPaths });
    assert.doesNotThrow(() => readArchitectureModuleDecisionFamily(unclassified), "the second control is valid literal family data");
    const originals = sources.map((source) => ({ path: source.path, bytes: readFileSync(join(root, source.path)) }));
    writeRegistrarFixture(root, unclassified);
    try {
      const unclassifiedFamily = readArchitectureModuleDecisionFamily(diskRegistrarFamily(root));
      assert.throws(() => architectureManifestOf(architectureSourcePaths(root), unclassifiedFamily.decisions.entries, unclassifiedFamily.decisions.defaults),
        (error: unknown) => error instanceof Error && (error as { code?: string }).code === "architecture_module_unclassified",
        "classification refusal is distinct from malformed literal data");
      let refused: ReturnType<typeof verifyS1Structure> | undefined;
      assert.doesNotThrow(() => { refused = verifyS1Structure(root); }, "S1 must structure a valid family whose defaults leave modules unclassified");
      assert.ok(refused);
      assert.equal(refused.ok, false);
      assert.ok(refused.violations.includes("architecture-module-registration-drift"));
    } finally {
      for (const source of originals) writeFileSync(join(root, source.path), source.bytes);
    }
    assert.deepEqual(verifyS1Structure(root), baseline, "restoring classification data restores the complete S1 control result");
  } finally {
    removeOwnedTemporaryDirectories();
  }
});
