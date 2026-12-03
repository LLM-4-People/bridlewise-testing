import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { HarnessError } from "../../src/kernel/errors.ts";
import { deepFreeze, sha256 } from "../../src/kernel/integrity.ts";
import { atomicWriteFile } from "../../src/filesystem/atomic-write.ts";
import { indexFilePath } from "../../src/git/repository-ownership.ts";
import { createTransactionalEditor } from "../../src/editor/transactional-editor.ts";
import { isLegacyForgeState, type WorkspaceRecord } from "../../src/workflow/workspace-contracts.ts";
import { afterSuccessfulWorkspaceExtension, createWorkspaceRecordStore, type WorkspaceEditExpectation } from "../../src/workflow/workspace-manager.ts";
import { wrapResult, type CommandDependencyNative } from "../../src/workflow/command-result.ts";
import { workspaceRecordStores } from "../../src/workflow/workspace-registry.ts";
import { repositoryRegistryArea } from "../../src/workflow/repository-registry.ts";
import { lockPathFor } from "../../src/workflow/resource-lock.ts";
import { tryAcquireFileLock } from "../../src/filesystem/file-lock.ts";
import type { WorkspaceForgeFactory } from "../../src/workflow/workspace-forge.ts";
import { bindTransientWriteRootCapability, compileExactWriteLease, EXACT_WRITE_LEASE_OPERATIONS } from "../../src/modules/effect-boundary/domain/write-lease.ts";
import { commitFile, forgeAt, initTempRepo, makeManager, makeTestConfig, mkWorkspaceTempDir, rawGit, registryOf, writeFile } from "./workspace-test-support.ts";

function expected(record: WorkspaceRecord): WorkspaceEditExpectation {
  const identity = record.lease.writeSetIdentity;
  if (identity === null) throw new Error("fixture requires a feature lease");
  return { revision: record.revision, generation: record.lease.generation,
    writeSetIdentity: identity, worktreePath: record.lease.worktreePath };
}
function hasCode(code: string) {
  return (error: unknown) => error instanceof HarnessError && error.code === code;
}
function create(path: string, content = "export const value = 2;\n") {
  return { path, preimageHash: sha256(""), operation: { kind: "replaceFile" as const, newContent: content } };
}

test("managed edit: a refused extension and fabricated Set cannot write the other owner's path", async () => {
  const { root } = initTempRepo("edit-admission-refused");
  const { manager } = makeManager(root, { config: makeTestConfig(mkWorkspaceTempDir("edit-admission-wt")) });
  const own = await manager.create({ agentName: "editor", mode: "feature", writeSet: ["src/own.ts"] });
  await manager.create({ agentName: "other", mode: "feature", writeSet: ["src/other.ts"] });
  await assert.rejects(() => manager.extend(own.workspaceId, ["src/other.ts"]));
  const dishonest = { expected: expected(own), edit: create("src/other.ts"), writeSet: new Set(["src/other.ts"]) };
  await assert.rejects(() => manager.edit(own.workspaceId, dishonest), hasCode("workspace_edit_path_unleased"));
  assert.equal(existsSync(join(own.lease.worktreePath, "src/other.ts")), false);
  assert.deepEqual(manager.status(own.workspaceId).lease.writeSet, ["src/own.ts"]);
});

test("managed edit: current lease writes through the existing transactional editor", async () => {
  const { root } = initTempRepo("edit-admission-pass");
  const { manager } = makeManager(root, { config: makeTestConfig(mkWorkspaceTempDir("edit-pass-wt")) });
  const own = await manager.create({ agentName: "editor", mode: "feature", writeSet: ["src/own.ts"] });
  const edit = create("src/own.ts");
  const result = await manager.edit(own.workspaceId, { expected: expected(own), edit });
  assert.equal(result.success, true);
  assert.equal(result.postimageHash, sha256(edit.operation.newContent));
  assert.equal(readFileSync(join(own.lease.worktreePath, edit.path), "utf8"), edit.operation.newContent);
});

test("managed edit: expired lease is refused without creating a target", async () => {
  const { root } = initTempRepo("edit-admission-expired");
  let clock = Date.now();
  const { manager } = makeManager(root, { config: makeTestConfig(mkWorkspaceTempDir("edit-expired-wt"), { leaseTtlMs: 10 }), now: () => new Date(clock) });
  const own = await manager.create({ agentName: "editor", mode: "feature", writeSet: ["src/own.ts"] });
  clock += 11;
  await assert.rejects(() => manager.edit(own.workspaceId, { expected: expected(own), edit: create("src/own.ts") }), hasCode("workspace_lease_expired"));
  assert.equal(existsSync(join(own.lease.worktreePath, "src/own.ts")), false);
});

test("managed edit: a later legitimate extension invalidates the old expected epoch", async () => {
  const { root } = initTempRepo("edit-admission-stale");
  const { manager } = makeManager(root, { config: makeTestConfig(mkWorkspaceTempDir("edit-stale-wt")) });
  const own = await manager.create({ agentName: "editor", mode: "feature", writeSet: ["src/own.ts"] });
  await manager.extend(own.workspaceId, ["src/second.ts"]);
  await assert.rejects(() => manager.edit(own.workspaceId, { expected: expected(own), edit: create("src/own.ts") }), hasCode("workspace_edit_epoch_changed"));
  assert.equal(existsSync(join(own.lease.worktreePath, "src/own.ts")), false);
});

// Public46fa has no normal HFP API. This controlled store update models its
// authority result without transplanting the private controller's HFP feature.
// It proves use-time epoch rejection; it is not an actual HFP integration run.
test("managed edit: controlled authority removal rejects the stale transfer epoch", async () => {
  const { root } = initTempRepo("edit-admission-transfer");
  const store = createWorkspaceRecordStore(workspaceRecordStores(registryOf(root)));
  const { manager } = makeManager(root, { config: makeTestConfig(mkWorkspaceTempDir("edit-transfer-wt")), records: store });
  const own = await manager.create({ agentName: "editor", mode: "feature", writeSet: ["src/own.ts", "src/keep.ts"] });
  const remaining = ["src/keep.ts"];
  const capability = bindTransientWriteRootCapability(deepFreeze({ workspaceId: own.workspaceId }));
  const effects = remaining.flatMap((relativePath) => EXACT_WRITE_LEASE_OPERATIONS.map((operation) => ({ operation, relativePath })));
  const identity = compileExactWriteLease(capability, effects).writeSetIdentity;
  store.save({ ...own, lease: { ...own.lease, writeSet: remaining, writeSetIdentity: identity, generation: own.lease.generation + 1 } });
  await assert.rejects(() => manager.edit(own.workspaceId, { expected: expected(own), edit: create("src/own.ts") }), hasCode("workspace_edit_epoch_changed"));
  assert.equal(existsSync(join(own.lease.worktreePath, "src/own.ts")), false);
});

test("managed edit: wrong root refuses even when the path and preimage are valid", async () => {
  const { root } = initTempRepo("edit-admission-root");
  const { manager } = makeManager(root, { config: makeTestConfig(mkWorkspaceTempDir("edit-root-wt")) });
  const own = await manager.create({ agentName: "editor", mode: "feature", writeSet: ["src/own.ts"] });
  const epoch = { ...expected(own), worktreePath: root };
  await assert.rejects(() => manager.edit(own.workspaceId, { expected: epoch, edit: create("src/own.ts") }), hasCode("workspace_edit_epoch_changed"));
  assert.equal(existsSync(join(root, "src/own.ts")), false);
  assert.equal(existsSync(join(own.lease.worktreePath, "src/own.ts")), false);
});

test("managed edit: lease prefix boundary does not admit a similar sibling", async () => {
  const { root } = initTempRepo("edit-admission-prefix");
  const { manager } = makeManager(root, { config: makeTestConfig(mkWorkspaceTempDir("edit-prefix-wt")) });
  const own = await manager.create({ agentName: "editor", mode: "feature", writeSet: ["src/owned"] });
  await assert.rejects(() => manager.edit(own.workspaceId, { expected: expected(own), edit: create("src/owned-other/a.ts") }), hasCode("workspace_edit_path_unleased"));
  assert.equal(existsSync(join(own.lease.worktreePath, "src/owned-other/a.ts")), false);
  assert.equal((await manager.edit(own.workspaceId, { expected: expected(own), edit: create("src/owned/a.ts") })).success, true);
});

// These next two cases exercise ONLY the generic existing editor's gated
// writer mechanism. They are not managed admission or an OS boundary claim.
test("editor gate mechanism: rollback passes through the same writer check", () => {
  const root = mkWorkspaceTempDir("edit-gated-rollback");
  const path = "value.ts", before = "export const value = 1;\n", after = "export const value = 2;\n";
  writeFile(root, path, before);
  let reads = 0, checks = 0, writes = 0;
  const editor = createTransactionalEditor({ repositoryRoot: root, writeSet: new Set([path]),
    reader: (file) => { reads += 1; return reads === 2 ? "post-read fault" : readFileSync(file, "utf8"); },
    atomicWriter: (file, content) => { checks += 1; writes += 1; return atomicWriteFile(file, content); } });
  const result = editor.applyEdit({ path, preimageHash: sha256(before), operation: { kind: "replaceFile", newContent: after } });
  assert.equal(result.success, false);
  assert.equal(result.rolledBack, true);
  assert.equal(result.rollbackFailed, false);
  assert.equal(checks, 2); assert.equal(writes, 2);
  assert.equal(readFileSync(join(root, path), "utf8"), before);
});

test("editor gate mechanism: authority refusal during rollback is retained honestly", () => {
  const root = mkWorkspaceTempDir("edit-gated-refused-rollback");
  const path = "value.ts", before = "export const value = 1;\n", after = "export const value = 2;\n";
  writeFile(root, path, before);
  let reads = 0, checks = 0, writes = 0, admitted = true;
  const editor = createTransactionalEditor({ repositoryRoot: root, writeSet: new Set([path]),
    reader: (file) => { reads += 1; if (reads === 2) { admitted = false; return "post-read fault"; } return readFileSync(file, "utf8"); },
    atomicWriter: (file, content) => { checks += 1; if (!admitted) return { success: false, reason: "fixture_authority_revoked" }; writes += 1; return atomicWriteFile(file, content); } });
  const result = editor.applyEdit({ path, preimageHash: sha256(before), operation: { kind: "replaceFile", newContent: after } });
  assert.equal(result.success, false);
  assert.equal(result.rollbackFailed, true);
  assert.equal(result.zeroDeltaVerified, false);
  assert.equal(checks, 2); assert.equal(writes, 1);
  assert.equal(readFileSync(join(root, path), "utf8"), after);
});

function completedDependency(): CommandDependencyNative {
  return { ending: "exited", exitCode: 0, status: 0, signal: null, outputComplete: true,
    supervision: { timedOut: false, interrupted: false, noOwnedChildren: true } };
}
async function extendedFixture(prefix: string) {
  const { root } = initTempRepo(prefix);
  const { manager } = makeManager(root, { config: makeTestConfig(mkWorkspaceTempDir(`${prefix}-wt`)) });
  const before = await manager.create({ agentName: "editor", mode: "feature", writeSet: ["src/own.ts"] });
  const record = await manager.extend(before.workspaceId, ["src/second.ts"]);
  const expectation = { workspaceId: record.workspaceId, revision: record.revision,
    generation: record.lease.generation, worktreePath: record.lease.worktreePath, paths: ["src/second.ts"] };
  return { manager, before, record, expectation };
}

test("workspace dependency: signed wrong action cannot construct an edit callback", async () => {
  const { record, expectation } = await extendedFixture("edit-dependency-action");
  let calls = 0;
  assert.throws(() => afterSuccessfulWorkspaceExtension(completedDependency(), { kind: "direct" },
    wrapResult("workspace extend", { action: "list", record }, { status: "pass" }), expectation,
    () => { calls += 1; }), hasCode("workspace_edit_dependency_invalid"));
  assert.equal(calls, 0);
});

test("workspace dependency: another workspace's valid record cannot construct edit", async () => {
  const { record, expectation } = await extendedFixture("edit-dependency-record");
  let calls = 0;
  assert.throws(() => afterSuccessfulWorkspaceExtension(completedDependency(), { kind: "direct" },
    wrapResult("workspace extend", { action: "extend", record }, { status: "pass" }),
    { ...expectation, workspaceId: "another-workspace-123456789abc" }, () => { calls += 1; }), hasCode("workspace_edit_dependency_invalid"));
  assert.equal(calls, 0);
});

test("workspace dependency: stale returned epoch cannot construct edit", async () => {
  const { record, before, expectation } = await extendedFixture("edit-dependency-epoch");
  let calls = 0;
  assert.throws(() => afterSuccessfulWorkspaceExtension(completedDependency(), { kind: "direct" },
    wrapResult("workspace extend", { action: "extend", record }, { status: "pass" }),
    { ...expectation, revision: before.revision, generation: before.lease.generation }, () => { calls += 1; }), hasCode("workspace_edit_dependency_invalid"));
  assert.equal(calls, 0);
});

test("workspace dependency: returned record must cover the selected exact path", async () => {
  const { record, expectation } = await extendedFixture("edit-dependency-path");
  let calls = 0;
  assert.throws(() => afterSuccessfulWorkspaceExtension(completedDependency(), { kind: "direct" },
    wrapResult("workspace extend", { action: "extend", record }, { status: "pass" }),
    { ...expectation, paths: ["src/second-other.ts"] }, () => { calls += 1; }), hasCode("workspace_edit_dependency_invalid"));
  assert.equal(calls, 0);
});

test("workspace dependency: exact outer native, extension action and record invoke one callback", async () => {
  const { record, expectation } = await extendedFixture("edit-dependency-pass");
  let calls = 0;
  const result = afterSuccessfulWorkspaceExtension(completedDependency(), { kind: "direct" },
    wrapResult("workspace extend", { action: "extend", record }, { status: "pass" }), expectation,
    (current) => { calls += 1; return current.workspaceId; });
  assert.equal(calls, 1);
  assert.equal(result, record.workspaceId);
});


test("managed edit: syntax refusal rejects before any later continuation", async () => {
  const { root } = initTempRepo("edit-admission-syntax");
  const { manager } = makeManager(root, { config: makeTestConfig(mkWorkspaceTempDir("edit-syntax-wt")) });
  const own = await manager.create({ agentName: "editor", mode: "feature", writeSet: ["src/own.ts"] });
  let calls = 0;
  await assert.rejects(async () => {
    await manager.edit(own.workspaceId, { expected: expected(own), edit: create("src/own.ts", "export const = ;\n") });
    calls += 1;
  }, (error: unknown) => error instanceof HarnessError && error.code === "workspace_edit_failed" &&
    error.safeDetails["editError"] === "syntax_error" && error.safeDetails["zeroDeltaVerified"] === true);
  assert.equal(calls, 0);
  assert.equal(existsSync(join(own.lease.worktreePath, "src/own.ts")), false);
});


function ownedBarrier() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => { release = resolve; });
  return { promise, release };
}

test("managed edit concurrency: ready shares the real operation key before its delayed state write", async () => {
  const { root } = initTempRepo("edit-ready-serialization");
  const config = makeTestConfig(mkWorkspaceTempDir("edit-ready-serialization-wt"));
  const { manager } = makeManager(root, { config });
  const own = await manager.create({ agentName: "editor", mode: "feature", writeSet: ["src/own.ts"] });
  const before = "export const value = 1;\n", after = "export const value = 2;\n";
  commitFile(own.lease.worktreePath, "src/own.ts", before);
  assert.equal((await manager.validate(own.workspaceId)).status, "pass");
  await manager.publish(own.workspaceId);
  const current = manager.status(own.workspaceId);
  assert.equal(current.state, "validating", "successful validation persists this state");
  const currentForge = current.forge;
  assert.ok(currentForge !== undefined && currentForge !== null && !isLegacyForgeState(currentForge));
  assert.equal(currentForge.ready, false);
  const entered = ownedBarrier(), resume = ownedBarrier();
  const delayedForge: WorkspaceForgeFactory = (target) => {
    const real = forgeAt(target.remoteUrl);
    return { ...real, pullRequest: async (number: number) => {
      entered.release();
      await resume.promise;
      return real.pullRequest(number);
    } };
  };
  const readyManager = makeManager(root, { config, forge: delayedForge }).manager;
  const editManager = makeManager(root, { config }).manager;
  const readyRun = readyManager.ready(own.workspaceId);
  // If READY refuses before the production barrier, fail on that exact error,
  // not a timer or a hung fixture and never credit the missing-guard negative.
  await Promise.race([entered.promise, readyRun.then(() => {
    throw new Error("ready completed without reaching the owned state-write barrier");
  })]);
  let crossedBoundary = false;
  try {
    const attempt = tryAcquireFileLock(lockPathFor(manager.registry.root,
      `workspace-publish.${own.workspaceId.toLowerCase()}`, repositoryRegistryArea(manager.registry, "locks")),
      { holder: "edit-ready-control", unreadableAfterMs: config.mergeLock.staleMs });
    if (attempt.state === "taken") {
      // Deliberate missing-READY-serialization mutant: the actual normal key
      // is free, so an edit can cross the awaited readiness boundary.
      attempt.handle.release();
      const result = await editManager.edit(own.workspaceId, { expected: expected(current), edit: {
        path: "src/own.ts", preimageHash: sha256(before), operation: { kind: "replaceFile", newContent: after },
      } });
      crossedBoundary = result.success;
      assert.equal(readFileSync(join(own.lease.worktreePath, "src/own.ts"), "utf8"), after);
      resume.release();
      await readyRun;
    } else {
      const editRun = editManager.edit(own.workspaceId, { expected: expected(current), edit: {
        path: "src/own.ts", preimageHash: sha256(before), operation: { kind: "replaceFile", newContent: after },
      } });
      resume.release();
      await readyRun;
      await assert.rejects(editRun, hasCode("workspace_edit_not_admitted"));
    }
  } finally {
    resume.release();
    await readyRun;
  }
  // In both variants, READY really resumed and persisted ready=true.
  const afterReadyForge = manager.status(own.workspaceId).forge;
  assert.ok(afterReadyForge !== undefined && afterReadyForge !== null && !isLegacyForgeState(afterReadyForge));
  assert.equal(afterReadyForge.ready, true);
  assert.equal(crossedBoundary, false, "a concurrent edit crossed READY's checked-before-await boundary");
  assert.equal(readFileSync(join(own.lease.worktreePath, "src/own.ts"), "utf8"), before);
});


for (const state of ["active", "validating"] as const) {
  test(`managed edit recovery: ${state} stays unchanged while the edit operation key is held`, async () => {
    const { root } = initTempRepo(`edit-recover-${state}`);
    const config = makeTestConfig(mkWorkspaceTempDir(`edit-recover-${state}-wt`));
    const { manager } = makeManager(root, { config });
    const own = await manager.create({ agentName: "editor", mode: "feature", writeSet: ["src/own.ts"] });
    const before = "export const value = 1;\n", after = "export const value = 2;\n";
    commitFile(own.lease.worktreePath, "src/own.ts", before);
    if (state === "validating") assert.equal((await manager.validate(own.workspaceId)).status, "pass");
    const current = manager.status(own.workspaceId);
    assert.equal(current.state, state);
    const beforeIndex = readFileSync(indexFilePath(own.lease.worktreePath, "directory"));
    const beforeHead = rawGit(own.lease.worktreePath, ["rev-parse", "HEAD"]);
    const held = tryAcquireFileLock(lockPathFor(manager.registry.root,
      `workspace-publish.${own.workspaceId.toLowerCase()}`, repositoryRegistryArea(manager.registry, "locks")),
      { holder: "edit-recovery-state-proof", unreadableAfterMs: config.mergeLock.staleMs });
    assert.ok(held.state === "taken");
    try {
      assert.deepEqual(await manager.recover(own.workspaceId), current, "recovery does not mutate an edit-eligible record");
      assert.deepEqual(manager.status(own.workspaceId), current);
      assert.equal(readFileSync(join(own.lease.worktreePath, "src/own.ts"), "utf8"), before);
      assert.deepEqual(readFileSync(indexFilePath(own.lease.worktreePath, "directory")), beforeIndex);
      assert.equal(rawGit(own.lease.worktreePath, ["rev-parse", "HEAD"]), beforeHead);
    } finally { held.handle.release(); }
    const result = await manager.edit(own.workspaceId, { expected: expected(current), edit: {
      path: "src/own.ts", preimageHash: sha256(before), operation: { kind: "replaceFile", newContent: after },
    } });
    assert.equal(result.success, true, "recovery did not consume or revoke the original edit authority");
    assert.equal(readFileSync(join(own.lease.worktreePath, "src/own.ts"), "utf8"), after);
    assert.deepEqual(manager.status(own.workspaceId).validationReport, current.validationReport, "historical qualification is retained");
  });
}
