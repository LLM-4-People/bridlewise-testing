/**
 * THE COMMIT GUARD CERTIFIES THE STAGED TREE — DRIVEN, IN A WORKING COPY.
 *
 * `scripts/commit-guard.ts` materializes the INDEX (the working-copy
 * builder's "staged" mode) and runs `harness check --skip-typecheck` and both
 * compile legs there, so the certificate describes what the commit records.
 * Every arm runs on a mirrored working copy of this repository (its own git
 * and index), never on the live checkout:
 *
 *   A. a staged, stale schema artifact is refused, naming the step;
 *   B. fresh bytes on disk with the stale bytes still staged: still refused
 *      (the working tree is not what is committed);
 *   C. staging the fresh bytes clears the refusal;
 *   D. regenerated outputs staged WITHOUT the source they were generated
 *      from are refused;
 *   E. sources and outputs staged but a SECOND source they were generated
 *      from left unstaged is refused; staging it too is accepted.
 *
 * The copy's own `typecheck` scripts are replaced (and staged) by a no-op in
 * the baseline: the compile legs are driven in `commit-compile-door.test.ts`;
 * here they must neither cost minutes nor fail on the copy's missing
 * dependencies, so the arms judge the generated facts alone.
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { indexEntries } from "../../src/git/index-entries.ts";
import { revisionFileText } from "../../src/git/repository-ownership.ts";
import { ROOT_POLICY } from "../../src/kernel/root-policy.ts";
import { generatedOutputPaths, repairAllBindings } from "../../src/workflow/hash-binding-registry.ts";
import { runBundleBuildStep } from "../../src/workflow/harness-commands.ts";
import { wrapResult } from "../../src/workflow/command-result.ts";
import { syncFrozenRecords } from "../../src/workflow/record-links.ts";
import { snapshotWorkingTree, stageInCopy } from "../../src/git/working-copy.ts";
import { createRepositoryWorkingCopy, removeRepositoryLocalTemporaryDirectory } from "../support/repository-local-temporary.ts";

function runGuard(root: string): Readonly<{ status: number; stderr: string }> {
  const result = spawnSync(process.execPath, [join(root, "engine", "scripts", "commit-guard.ts"), root], {
    cwd: root, encoding: "utf8", timeout: 600_000, maxBuffer: 1 << 26,
  });
  return { status: result.status ?? -1, stderr: result.stderr };
}

/** Prepare the two edited inputs' bindings and bundle, then let the complete sync verify its fixed point. */
async function regenerate(engineRoot: string): Promise<void> {
  const repaired = repairAllBindings(engineRoot, { write: true });
  assert.equal(repaired.allMatch, true, "The fixture must repair the requirements pins");
  // The four trace identities depend on constants initialized when requirements.ts loads.
  // Load the copy's binding owner after its new requirements pins are on disk.
  const bindingModule = pathToFileURL(join(engineRoot, "src", "workflow", "hash-binding-registry.ts"));
  const copyBindings: typeof import("../../src/workflow/hash-binding-registry.ts") = await import(bindingModule.href);
  assert.equal(copyBindings.repairAllBindings(engineRoot, { write: true }).allMatch, true, "The fixture must repair the trace identities");
  const bundle = await runBundleBuildStep(engineRoot);
  assert.equal(bundle.status, "pass", "The copy's bundle must build from the repaired sources");
  const result = spawnSync(process.execPath, [join(engineRoot, "src", "cli.ts"), "harness", "sync"], {
    cwd: engineRoot, encoding: "utf8", timeout: 600_000, maxBuffer: 1 << 26,
  });
  assert.equal(result.status, 0, `one harness sync must converge: ${`${result.stdout}${result.stderr}`.slice(-3000)}`);
}

/** Replaces a package's `typecheck` script with a no-op (see the header). */
function stubTypecheck(packageJson: string): void {
  const manifest = JSON.parse(readFileSync(packageJson, "utf8")) as { scripts: Record<string, string> };
  manifest.scripts["typecheck"] = "node -e \"\"";
  writeFileSync(packageJson, `${JSON.stringify(manifest, null, 2)}\n`);
}

/** Exact staged sources and generated blobs keep the missing-input witnesses independent. */
function stagedFactsEntries(root: string, sources: Readonly<Record<string, string>>) {
  for (const [path, text] of Object.entries(sources)) {
    assert.equal(revisionFileText(root, "", path, "directory"), text, `the staged source ${path}`);
  }
  const outputs = generatedOutputPaths();
  const entries = indexEntries(root, "directory");
  assert.ok(entries.some((entry) => outputs.has(entry.path)), "the witness must hold staged generated outputs");
  assert.ok(entries.every((entry) => entry.stage === 0), "the staged tree must be resolved");
  return entries;
}

test("The commit guard accepts fresh staged outputs and refuses stale outputs or either missing source", async () => {
  const copy = createRepositoryWorkingCopy("commit-guard-facts-");
  try {
    stubTypecheck(join(copy.root, "package.json"));
    stubTypecheck(join(copy.engineRoot, "package.json"));
    // Every stage goes through the one staging door (a raw `git add` in a
    // copy freshens the borrowed store's packs, wf1a-correctness §5).
    // Baseline: the copy's whole tree committed in its OWN repository, so the
    // staged tree starts equal to the (coherent) working tree and only what
    // each arm stages is under judgement.
    stageInCopy(copy.root, ["."]);
    // A commit in a copy through the one snapshot door: `git commit` re-wrote
    // unchanged subtrees whose cache-tree was invalid, and git freshened the
    // canonical store's packs holding them (measured: five packs per run).
    snapshotWorkingTree(copy.root, { message: "baseline", advanceHead: true, identity: { name: "Commit Guard Test", email: "guard.invalid@example.invalid" } });
    const artifact = join(copy.engineRoot, ROOT_POLICY.configuration.contract.generatedSchemaPath);
    const fresh = readFileSync(artifact, "utf8");

    // A. stale bytes staged.
    writeFileSync(artifact, `${fresh.trimEnd()} \n`);
    stageInCopy(copy.root, [artifact]);
    const stale = runGuard(copy.root);
    assert.equal(stale.status, 1, stale.stderr);
    assert.match(stale.stderr, /STAGED engine's generated facts/u);
    assert.match(stale.stderr, /config-schema-artifact/u);

    // B. fresh on disk, stale still staged: the commit would record the stale bytes.
    writeFileSync(artifact, fresh);
    const unstaged = runGuard(copy.root);
    assert.equal(unstaged.status, 1, unstaged.stderr);
    assert.match(unstaged.stderr, /config-schema-artifact/u);

    // C. staged fresh: accepted.
    stageInCopy(copy.root, [artifact]);
    const staged = runGuard(copy.root);
    assert.equal(staged.status, 0, staged.stderr);

    // Generate once from BOTH edits. Each refusal below leaves exactly one
    // source old in the index; they share the same generated output blobs.
    const registry = join(copy.engineRoot, ROOT_POLICY.requirements.registryFile);
    const narrative = join(copy.engineRoot, ROOT_POLICY.requirements.sourceArtifact);
    const registryPath = registry.slice(copy.root.length + 1);
    const narrativePath = narrative.slice(copy.root.length + 1);
    const oldRegistry = readFileSync(registry, "utf8");
    const oldNarrative = readFileSync(narrative, "utf8");
    const baselineEntries = indexEntries(copy.root, "directory");
    // A format-valid source edit: an extra final newline would be refused by format alone.
    const editedRegistry = oldRegistry.replace('"artifactRole": "', '"artifactRole":  "');
    const editedNarrative = `${oldNarrative}An edited line.\n`;
    assert.notEqual(editedRegistry, oldRegistry, "the registry edit must change a source");
    writeFileSync(registry, editedRegistry);
    writeFileSync(narrative, editedNarrative);
    await regenerate(copy.engineRoot);

    // D. The narrative is staged; ONLY the registry source is missing.
    stageInCopy(copy.root, [...generatedOutputPaths(), narrativePath]);
    const sourcelessEntries = stagedFactsEntries(copy.root, {
      [registryPath]: oldRegistry, [narrativePath]: editedNarrative,
    });
    const generated = generatedOutputPaths();
    assert.notDeepEqual(
      sourcelessEntries.filter((entry) => generated.has(entry.path)),
      baselineEntries.filter((entry) => generated.has(entry.path)),
      "the real generator must change staged generated output blobs",
    );
    const sourceless = runGuard(copy.root);
    assert.equal(sourceless.status, 1, `outputs staged without their source must be refused:\n${sourceless.stderr}`);
    assert.match(sourceless.stderr, /STAGED engine's generated facts/u);
    assert.match(sourceless.stderr, /hash-bindings/u);

    // E. Stage the edited registry with the ORIGINAL narrative, then restore
    // the edited narrative only on disk. No generator runs between D and F.
    writeFileSync(narrative, oldNarrative);
    stageInCopy(copy.root, ["engine"]);
    writeFileSync(narrative, editedNarrative);
    const secondSourceEntries = stagedFactsEntries(copy.root, {
      [registryPath]: editedRegistry, [narrativePath]: oldNarrative,
    });
    const secondSource = runGuard(copy.root);
    assert.equal(secondSource.status, 1, `an unstaged second source must be refused:\n${secondSource.stderr}`);
    assert.match(secondSource.stderr, /STAGED engine's generated facts/u);
    assert.match(secondSource.stderr, /hash-bindings/u);
    stageInCopy(copy.root, [narrative]);
    const coherentEntries = stagedFactsEntries(copy.root, {
      [registryPath]: editedRegistry, [narrativePath]: editedNarrative,
    });
    for (const [entries, missingSource] of [[sourcelessEntries, registryPath], [secondSourceEntries, narrativePath]] as const) {
      assert.deepEqual(
        entries.filter((entry) => entry.path !== missingSource),
        coherentEntries.filter((entry) => entry.path !== missingSource),
        `only the missing source ${missingSource} may differ from the accepted staged tree`,
      );
    }
    const coherent = runGuard(copy.root);
    assert.equal(coherent.status, 0, coherent.stderr);
  } finally {
    removeRepositoryLocalTemporaryDirectory(copy.root);
  }
});

test("commit guard: EVERY commit is certified for its frozen records — a docs-only commit that edits a pinned frozen record is refused, named", () => {
  const copy = createRepositoryWorkingCopy("commit-guard-frozen-");
  try {
    stubTypecheck(join(copy.root, "package.json"));
    stubTypecheck(join(copy.engineRoot, "package.json"));
    // A tree that carries no frozen-record population (the public snapshot
    // publishes none) still proves the guard: plant one record outside the
    // engine and pin it through the frozen-record owner, so the refusal below
    // never depends on which records a tree happens to hold.
    if (!existsSync(join(copy.root, ROOT_POLICY.verification.frozenRecordManifest))) {
      const plantedRoot = ROOT_POLICY.verification.frozenRecordRoots.find((root) => !root.startsWith("engine/"))!;
      mkdirSync(join(copy.root, plantedRoot), { recursive: true });
      writeFileSync(join(copy.root, plantedRoot, "planted-frozen-record.md"), "# A planted frozen record\n\nIts bytes are pinned.\n");
      syncFrozenRecords(copy.root, true);
    }
    stageInCopy(copy.root, ["."]);
    snapshotWorkingTree(copy.root, { message: "baseline", advanceHead: true, identity: { name: "Commit Guard Test", email: "guard.invalid@example.invalid" } });
    const manifest = JSON.parse(readFileSync(join(copy.root, ROOT_POLICY.verification.frozenRecordManifest), "utf8")) as { files: Record<string, string> };
    const record = Object.keys(manifest.files).find((path) => !path.startsWith(`${ROOT_POLICY.verification.frozenRecordRoots.find((root) => root.startsWith("engine/")) ?? "engine/"}`))!;
    assert.ok(!record.startsWith("engine/"), `a frozen record outside the engine, so the commit touches no engine path: ${record}`);
    appendFileSync(join(copy.root, record), "\nrewritten history\n");
    stageInCopy(copy.root, [record]);
    const refused = runGuard(copy.root);
    assert.equal(refused.status, 1, refused.stderr);
    assert.match(refused.stderr, /\[commit-guard\] frozen records \(staged tree\): fail/u);
    assert.ok(refused.stderr.includes(`history changed: ${record}`), refused.stderr);
  } finally {
    removeRepositoryLocalTemporaryDirectory(copy.root);
  }
});


test("commit guard: a success payload certifies only a successful native check process", () => {
  const copy = createRepositoryWorkingCopy("commit-guard-native-status-");
  try {
    stubTypecheck(join(copy.root, "package.json"));
    stubTypecheck(join(copy.engineRoot, "package.json"));
    stageInCopy(copy.root, ["."]);
    snapshotWorkingTree(copy.root, { message: "baseline", advanceHead: true, identity: { name: "Commit Guard Test", email: "guard.invalid@example.invalid" } });
    const cli = join(copy.engineRoot, "src", "cli.ts");
    const cases = [
      { status: 0, allPassed: true },
      { status: 1, allPassed: true },
      { status: 70, allPassed: true },
      { status: 0, allPassed: false },
    ];
    const observed = cases.map((controlled) => {
      const payload = wrapResult("check", {
        allPassed: controlled.allPassed,
        synthetic: {
          step: "synthetic-step",
          status: controlled.allPassed ? "pass" : "fail",
          message: "preserved diagnostic",
        },
      });
      writeFileSync(cli, `process.stdout.write(${JSON.stringify(`${JSON.stringify(payload)}\n`)});\nprocess.exitCode = ${String(controlled.status)};\n`);
      stageInCopy(copy.root, [cli]);
      return { ...controlled, result: runGuard(copy.root) };
    });
    assert.deepEqual(
      observed.map(({ status, allPassed, result }) => ({ status, allPassed, guardStatus: result.status })),
      cases.map(({ status, allPassed }) => ({ status, allPassed, guardStatus: status === 0 && allPassed ? 0 : 1 })),
      "both native failures must be observed before judging the complete controlled matrix",
    );
    for (const controlled of observed) {
      const passes = controlled.status === 0 && controlled.allPassed;
      if (passes) {
        assert.ok(controlled.result.stderr.includes("[commit-guard] staged generated facts (harness check --skip-typecheck): pass ("));
      } else {
        assert.match(controlled.result.stderr, new RegExp(`harness check exit ${String(controlled.status)}`, "u"));
        if (!controlled.allPassed) assert.match(controlled.result.stderr, /synthetic-step: preserved diagnostic/u);
      }
    }
  } finally {
    removeRepositoryLocalTemporaryDirectory(copy.root);
  }
});
