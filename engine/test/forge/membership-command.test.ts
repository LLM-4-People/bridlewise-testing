/** Host ordering/recovery controls. The real journal, apply owner, lock owner and
 * existing in-memory projection store run together; no second GitHub fixture. */
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { withCurrentNodeRuntimeForFilesystemMechanismTest } from "../../src/filesystem/durable-filesystem-internal.ts";
import { HarnessError } from "../../src/kernel/errors.ts";
import { canonicalHash } from "../../src/kernel/integrity.ts";
import { repositoryRegistry } from "../../src/workflow/repository-registry.ts";
import { PROJECTION_SCHEMA, type Projection } from "../../src/workflow/forge/projector/model.ts";
import { runForgeCli, type ForgeCliWiring } from "../../src/workflow/forge/cli.ts";
import { projectMembershipCommands, type ProjectMembershipPlan, type ProjectMembershipResult, type ProjectMembershipRequest } from "../../src/workflow/forge/projector/membership-command.ts";
import { immutableProjectionJournal, type ProjectionOperationJournal } from "../../src/workflow/forge/projector/operation-journal.ts";
import type { ProjectMembershipObservation, ProjectMembershipTarget } from "../../src/workflow/forge/projector/github-store.ts";
import { withTempDirAsync } from "../support/temp-dir.ts";
import { memoryStore } from "./projection-store.ts";

const SOURCE = "a".repeat(40);
const LATER = "b".repeat(40);
const TARGET: ProjectMembershipTarget = { id: "project-node", title: "Fixture Project", organizationId: "organization-node", repositoryId: 1, repositoryNodeId: "repository-node" };
const REQUEST: ProjectMembershipRequest = { source: SOURCE, projectId: TARGET.id, keys: ["TASK-ONE"], policy: { foreignEdit: "approval", allowance: 1 } };
const FULL: Projection = {
  schema: PROJECTION_SCHEMA, source: SOURCE, ledger: null,
  objects: [
    { class: "issue", key: "UNADOPTED", fields: { title: "Must never be created" } },
    { class: "issue", key: "TASK-ONE", adopt: 104, fields: { title: "Reporter-owned face" } },
    { class: "project-item", key: "TASK-ONE", adopt: 104, fields: { projectId: TARGET.id, issueKey: "TASK-ONE" } },
    { class: "project-item", key: "TASK-TWO", adopt: 105, fields: { projectId: TARGET.id, issueKey: "TASK-TWO" } },
  ],
};
async function fixture(run: (fixture: Awaited<ReturnType<typeof setup>>) => Promise<void>): Promise<void> {
  await withCurrentNodeRuntimeForFilesystemMechanismTest(() =>
    withTempDirAsync("membership-command-", async (dir) => run(await setup(dir))),
  );
}
async function setup(dir: string) {
  const common = join(dir, "git");
  mkdirSync(common, { mode: 0o700 });
  const registry = repositoryRegistry(common);
  const journal = immutableProjectionJournal(registry);
  const memory = memoryStore();
  let source = SOURCE;
  let finalSourceChange = false;
  let sourceRefusal: HarnessError | null = null;
  let failReturnedObservation = false;
  let failFinish = false;
  let firstEffectSawIntent = false;
  let failFinalRead = false;
  let refuseNextRead = false;
  let restored: readonly Readonly<{ issueKey: string; itemId: string }>[] = [];
  let returnedAddInvocations = 0;
  let observedItemId = "actual-returned-item";
  let nextReturnedItemId = "actual-returned-item";
  const requested: Extract<ProjectMembershipObservation, { phase: "membership-write-requested" }> = {
    phase: "membership-write-requested", projectId: TARGET.id, issueKey: "TASK-ONE", requestedIssueNodeId: "issue-node",
    sourceFace: { key: "TASK-ONE", number: 104, id: 1040, nodeId: "issue-node" },
    repository: { id: TARGET.repositoryId, nodeId: TARGET.repositoryNodeId, organizationId: TARGET.organizationId, fullName: "fixture/project" },
  };
  const returned = (): ProjectMembershipObservation => ({ phase: "membership-write-returned", projectId: TARGET.id, issueKey: "TASK-ONE", requestedIssueNodeId: "issue-node", returnedItemId: nextReturnedItemId });
  const flakyJournal: ProjectionOperationJournal = {
    ...journal,
    finish: (input) => {
      if (failFinish) { failFinish = false; throw new HarnessError("The fixture refuses the result write.", "fixture_result_write_failed"); }
      return journal.finish(input);
    },
    observe: (intent, event) => {
      if (failReturnedObservation && event.phase === "membership-write-returned") throw new HarnessError("The private fixture refuses an observation write.", "fixture_observation_write_failed");
      return journal.observe(intent, event);
    },
  };
  const commands = projectMembershipCommands({
    registry, sourceTarget: { localBranch: "fixture-main", trunk: "main", repository: "fixture/project", remoteUrlSha256: canonicalHash("fixture-remote") }, configurationSha256: canonicalHash({ fixture: true }), operatorLabel: "fixture credential label",
    lockOptions: { timeoutMs: 1000, pollIntervalMs: 1 }, currentSource: async () => {
      if (sourceRefusal !== null) throw sourceRefusal;
      return source;
    },
    compute: (source) => { const projection = { ...FULL, source }; return { projection, digest: canonicalHash(projection) }; }, target: async () => TARGET,
    journal: flakyJournal,
    store: (_target, observe, expected = []) => {
      restored = expected;
      return {
      read: async (classes, adoptions) => {
        if (failFinalRead && returnedAddInvocations > 0) { failFinalRead = false; throw new HarnessError("The fixture lost the final read.", "fixture_final_read_failed"); }
        const live = await memory.store.read(classes, adoptions);
        await observe({ phase: "membership-read", purpose: expected.length > 0 ? "read-after-known-write" : "read",
          requestedProjectId: TARGET.id, project: { id: TARGET.id, organizationId: TARGET.organizationId, public: false },
          repository: { id: TARGET.repositoryId, nodeId: TARGET.repositoryNodeId, fullName: "fixture/project", organizationId: TARGET.organizationId },
          sourceFaces: [requested.sourceFace],
          items: live.filter((object) => object.class === "project-item" && object.key === "TASK-ONE").map(() => ({ itemId: observedItemId, issueKey: "TASK-ONE", contentKind: "issue", contentId: "issue-node", repositoryNodeId: TARGET.repositoryNodeId, archived: false })),
          exhausted: true, semanticComplete: true, failureCode: null });
        // B's real shared-client controls own the ID comparison. This host fault
        // injection exercises its typed boundary and durable ending, not a copy.
        if (refuseNextRead) { refuseNextRead = false; throw new HarnessError("The fixture has a different returned native ID.", "projection_store_membership_readback_changed"); }
        return live;
      },
      write: async (write) => {
        const scope = { repositoryId: TARGET.repositoryId, repositoryNodeId: TARGET.repositoryNodeId, organizationId: TARGET.organizationId, projectId: TARGET.id, classes: ["project-item"] as const };
        firstEffectSawIntent = journal.pending(scope).length === 1;
        await observe(requested);
        await memory.store.write(write);
        returnedAddInvocations++;
        observedItemId = nextReturnedItemId;
        if (finalSourceChange) source = LATER;
        await observe(returned());
      },
    }; },
  });
  return { root: dir, commands, journal, memory, returned: () => returnedAddInvocations, sawIntent: () => firstEffectSawIntent,
    refuseSource: (error: HarnessError) => { sourceRefusal = error; },
    setSource: (value: string) => { source = value; }, changeAfterEffect: () => { finalSourceChange = true; },
    failReturnedJournal: () => { failReturnedObservation = true; }, failFinish: () => { failFinish = true; },
    failFinalRead: () => { failFinalRead = true; }, refuseNextRead: () => { refuseNextRead = true; }, restored: () => restored,
    replaceObservedMember: (itemId: string) => { observedItemId = itemId; memory.put({ class: "project-item", key: "TASK-ONE", owned: true, fields: { projectId: TARGET.id, issueKey: "TASK-ONE" } }); },
    nextReturnedItem: (itemId: string) => { nextReturnedItemId = itemId; } };
}

test("membership host applies only selected adopted members; second same D makes no ensure or provider invocation", async () => fixture(async (f) => {
  const plan = await f.commands.plan(REQUEST);
  assert.deepEqual(plan.projection.objects.map((object) => `${object.class}/${object.key}`), ["project-item/TASK-ONE"]);
  assert.notEqual(plan.desiredDigest, plan.fullProjectionDigest);
  const first = await f.commands.apply(plan);
  assert.equal(first.failure, null);
  assert.equal(first.receipt?.verified, true);
  assert.equal(f.sawIntent(), true, "the immutable intent must exist at the first actual store effect");
  assert.deepEqual(f.memory.writes().map((write) => `${write.class}/${write.key}`), ["project-item/TASK-ONE"]);
  assert.equal(f.memory.get("issue", "UNADOPTED"), undefined);
  const second = await f.commands.apply(await f.commands.plan(REQUEST));
  assert.equal(second.failure, null);
  assert.equal(second.receipt?.verified, true);
  assert.equal(second.accounting.logicalEnsures, 0);
  assert.equal(second.accounting.returnedAddInvocations, 0);
  assert.equal(second.accounting.createdByThisOperation, "unknown");
  assert.equal(f.returned(), 1);
}));

test("a source or observed-plan change refuses before intent/effect instead of applying a stale preview", async () => fixture(async (f) => {
  const plan = await f.commands.plan(REQUEST);
  f.setSource(LATER);
  const result = await f.commands.apply(plan);
  assert.equal(result.failure?.code, "projection_membership_source_changed");
  assert.equal(result.intent, null);
  assert.equal(result.receipt, null);
  assert.equal(f.memory.writes().length, 0);
  f.setSource(SOURCE);
  f.memory.put({ class: "project-item", key: "TASK-ONE", fields: { projectId: TARGET.id, issueKey: "TASK-ONE" }, owned: true });
  const changed = await f.commands.apply(plan);
  assert.equal(changed.failure?.code, "projection_membership_plan_changed");
  assert.equal(f.memory.writes().length, 0);
}));

test("unadopted and nonexistent selections are rejected without broad issue creation", async () => fixture(async (f) => {
  for (const key of ["UNADOPTED", "MISSING"]) {
    await assert.rejects(f.commands.plan({ ...REQUEST, keys: [key] }), { code: "projection_membership_source_unadopted" });
  }
  assert.equal(f.memory.writes().length, 0);
}));

test("a returned native item ID survives a failed durable observation without claiming original success", async () => fixture(async (f) => {
  const plan = await f.commands.plan(REQUEST);
  f.failReturnedJournal();
  const result = await f.commands.apply(plan);
  assert.notEqual(result.failure, null);
  assert.equal(result.journalFailure?.code, "fixture_observation_write_failed");
  assert.equal(result.receipt?.verified, false);
  assert.equal(result.accounting.returnedAddInvocations, 1);
  assert.equal(result.accounting.logicalEnsures, 0, "the apply owner never acknowledged this ensure after its callback failed");
  assert.deepEqual(result.unpersistedObservations, [{ phase: "membership-write-returned", projectId: TARGET.id, issueKey: "TASK-ONE", requestedIssueNodeId: "issue-node", returnedItemId: "actual-returned-item" }]);
  assert.equal(result.history, null);
  assert.equal(f.journal.pending(plan.scope).length, 1);
  assert.equal(f.memory.get("project-item", "TASK-ONE")?.fields.projectId, TARGET.id);
}));

test("a source move after a known receipt retains the genuine deletion baseline, separately from the failed source predicate", async () => fixture(async (f) => {
  const plan = await f.commands.plan(REQUEST);
  f.changeAfterEffect();
  const result = await f.commands.apply(plan);
  assert.equal(result.failure?.code, "projection_membership_source_changed");
  assert.equal(result.receipt?.verified, true);
  assert.equal(result.history?.result.outcome, "receipt");
  assert.equal(result.history?.result.outcome === "receipt" && result.history.result.receipt.verified, true, "persist the actual observed attempt instead of losing its baseline");
  assert.equal(f.journal.pending(plan.scope).length, 0);
  f.memory.remove("project-item", "TASK-ONE");
  const currentPlan = await f.commands.plan({ ...REQUEST, source: LATER });
  const later = await f.commands.apply(currentPlan);
  assert.equal(later.failure?.code, "projection_drift");
  assert.equal(later.receipt?.foreignEdits[0]?.change, "deleted");
  assert.equal(f.returned(), 1);
}));

test("unknown final read remains pending; read-only settlement restores original native returned IDs", async () => fixture(async (f) => {
  const plan = await f.commands.plan(REQUEST);
  f.failFinalRead();
  const result = await f.commands.apply(plan);
  assert.equal(result.failure?.code, "fixture_final_read_failed");
  assert.equal(result.receipt, null);
  assert.equal(result.history, null);
  assert.equal(f.journal.pending(plan.scope).length, 1);
  const inspection = await f.commands.inspect(TARGET.id);
  assert.deepEqual(inspection.pendingObservations[0]?.intent, result.intent?.reference);
  assert.equal(inspection.pendingObservations[0]?.observations.some((entry) => entry.event.phase === "membership-write-returned" && entry.event.returnedItemId === "actual-returned-item"), true,
    "inspect must expose the actual pending native return before a caller chooses settlement");
  const prohibited = await f.commands.apply(await f.commands.plan(REQUEST));
  assert.equal(prohibited.failure?.code, "projection_operation_pending");
  assert.equal(f.returned(), 1);
  f.setSource(LATER);
  const settled = await f.commands.settle(plan.scope);
  assert.equal(settled.failure, null);
  assert.equal(settled.mode, "read-only-settlement");
  assert.equal(settled.history?.result.completion, "observed-read-only");
  assert.equal(settled.receipt?.writes.length, 0);
  assert.deepEqual(f.restored(), [{ issueKey: "TASK-ONE", itemId: "actual-returned-item" }]);
  assert.equal(settled.priorObservations.some((entry) => entry.event.phase === "membership-write-returned"), true);
  assert.equal(f.journal.pending(plan.scope).length, 0);
  assert.equal(f.returned(), 1);
}));

test("unverified read-only settlement closes only the observed attempt, preserves original IDs, and never recreates a deleted member", async () => fixture(async (f) => {
  const plan = await f.commands.plan(REQUEST);
  f.failFinalRead();
  await f.commands.apply(plan);
  f.memory.remove("project-item", "TASK-ONE");
  const settled = await f.commands.settle(plan.scope);
  assert.equal(settled.receipt?.verified, false);
  assert.equal(settled.receipt?.writes.length, 0);
  assert.equal(settled.receipt?.refusals.some((refusal) => refusal.code === "projection_membership_read_only"), true);
  assert.equal(settled.priorObservations.some((entry) => entry.event.phase === "membership-write-returned"), true);
  assert.equal(settled.history?.result.outcome, "receipt");
  assert.equal(settled.history?.result.outcome === "receipt" && settled.history.result.receipt.verified, false);
  assert.equal(f.journal.pending(plan.scope).length, 0);
  await f.commands.plan(REQUEST);
  assert.deepEqual(f.restored(), [], "completed native evidence remains audit history, not a new operation's permanent identity rule");
  assert.equal(f.returned(), 1);
}));


test("read-only settlement reports a configured source refusal and keeps the original add evidence", async () => fixture(async (f) => {
  const plan = await f.commands.plan(REQUEST);
  f.failFinalRead();
  const attempted = await f.commands.apply(plan);
  assert.equal(attempted.intent !== null, true);
  f.refuseSource(new HarnessError("private fixture detail", "projection_membership_configuration_changed"));
  const settled = await f.commands.settle(plan.scope);
  assert.equal(settled.status, "fail");
  assert.deepEqual(settled.failure, { code: "projection_membership_configuration_changed" });
  assert.equal(settled.receipt, null);
  assert.equal(settled.history?.result.outcome, "read-only-failure");
  assert.equal(attempted.observations.some(event => event.phase === "membership-write-returned"), true);
  assert.equal(f.returned(), 1);
}));

test("an initial read-only native-ID refusal records a real failure result, never a fabricated receipt", async () => fixture(async (f) => {
  const plan = await f.commands.plan(REQUEST);
  f.failFinalRead();
  await f.commands.apply(plan);
  f.refuseNextRead();
  const settled = await f.commands.settle(plan.scope);
  assert.equal(settled.failure?.code, "projection_store_membership_readback_changed");
  assert.equal(settled.receipt, null);
  assert.equal(settled.journalFailure, null);
  assert.equal(settled.history?.result.outcome, "read-only-failure");
  assert.equal(settled.history?.result.outcome === "read-only-failure" && settled.history.result.failure.code, "projection_store_membership_readback_changed");
  assert.equal(settled.history !== null && Object.hasOwn(settled.history.result, "receipt"), false);
  assert.equal(f.journal.pending(plan.scope).length, 0);
  assert.equal(Object.keys(settled.history?.nativeEvidence ?? {}).includes("TASK-ONE"), true);
  assert.equal(f.returned(), 1);
}));


test("a normal result-write failure is separate and cannot skip the after-effect source guard", async () => fixture(async (f) => {
  const plan = await f.commands.plan(REQUEST);
  f.failFinish();
  f.changeAfterEffect();
  const result = await f.commands.apply(plan);
  assert.equal(result.journalFailure?.code, "fixture_result_write_failed");
  assert.equal(result.failure?.code, "projection_membership_source_changed");
  assert.equal(result.receipt?.verified, true);
  assert.equal(result.history, null);
  assert.equal(f.journal.pending(plan.scope).length, 1);
  assert.equal(result.observations.some((event) => event.phase === "membership-write-returned"), true);
}));

test("the actual forge CLI dispatch binds a reviewed plan and exposes pending/settled outcomes through existing wiring", async () => fixture(async (f) => {
  const unused = (): never => assert.fail("membership never reaches the Apps/settings fixture ports");
  const wiring: ForgeCliWiring = {
    settings: unused, endpoint: unused, keyHome: unused, maintainerCli: unused, appsPage: unused,
    membership: (_root, credential, target) => {
      assert.equal(credential.principal, "token:M2B_UNUSED_FIXTURE_TOKEN");
      assert.equal(target, "fixture-main");
      return f.commands;
    },
  };
  const run = (verb: string, rest: readonly string[]) => runForgeCli(f.root, ["project", "membership", verb, ...rest], () => {}, wiring);
  const common = ["--target", "fixture-main", "--id", TARGET.id, "--token-env", "M2B_UNUSED_FIXTURE_TOKEN"];
  const operands = [...common, "--source", SOURCE, "--item", "TASK-ONE", "--allowance", "1", "--foreign-edit", "approval"];
  const preview = await run("plan", operands);
  const reviewed = preview.result.result as { planDigest: string; plan: ProjectMembershipPlan };
  assert.equal(preview.result.status, "pass");
  assert.equal(reviewed.planDigest, canonicalHash(reviewed.plan));
  await assert.rejects(run("apply", [...operands, "--plan-digest", "0".repeat(64)]), { code: "projection_membership_plan_changed" });
  assert.equal(f.memory.writes().length, 0, "a mismatched reviewed plan cannot reach a store effect");
  const applied = await run("apply", [...operands, "--plan-digest", reviewed.planDigest]);
  assert.equal(applied.result.status, "pass");
  assert.equal((applied.result.result as ProjectMembershipResult).receipt?.verified, true);
  assert.equal(f.returned(), 1);
  // A real result-write refusal on a new zero-diff attempt creates an honest pending intent.
  const next = (await run("plan", operands)).result.result as { planDigest: string };
  f.failFinish();
  const interrupted = await run("apply", [...operands, "--plan-digest", next.planDigest]);
  assert.equal(interrupted.result.status, "fail");
  assert.equal(Object.hasOwn(interrupted.result.result as ProjectMembershipResult, "status"), false);
  assert.equal((interrupted.result.result as ProjectMembershipResult).journalFailure?.code, "fixture_result_write_failed");
  const inspection = await run("inspect", common);
  assert.equal((inspection.result.result as { pending: readonly unknown[] }).pending.length, 1);
  const settled = await run("settle", common);
  const outcome = settled.result.result as ProjectMembershipResult;
  assert.equal(settled.result.status, "pass");
  assert.equal(Object.hasOwn(outcome, "status"), false);
  assert.equal(outcome.mode, "read-only-settlement");
  assert.equal(outcome.history?.result.completion, "observed-read-only");
  assert.equal(outcome.receipt?.writes.length, 0);
  assert.equal(outcome.accounting.createdByThisOperation, "unknown");
  assert.equal(f.returned(), 1);
}));


test("failed native A settles explicitly; a separate fresh operation observes current B without a new add or rewriting A's failure", async () => fixture(async (f) => {
  const firstPlan = await f.commands.plan(REQUEST);
  f.failFinalRead();
  await f.commands.apply(firstPlan);
  f.replaceObservedMember("replacement-native-B");
  f.refuseNextRead();
  const settledA = await f.commands.settle(firstPlan.scope);
  assert.equal(settledA.failure?.code, "projection_store_membership_readback_changed");
  assert.deepEqual(f.restored(), [{ issueKey: "TASK-ONE", itemId: "actual-returned-item" }], "same pending A must retain its exact known return");
  assert.equal(settledA.history?.result.outcome, "read-only-failure");
  assert.equal(f.journal.pending(firstPlan.scope).length, 0);
  const failedAReference = settledA.history?.reference;
  const freshPlan = await f.commands.plan(REQUEST);
  assert.deepEqual(f.restored(), [], "fresh plan cannot seed completed A into B's current membership read");
  const current = await f.commands.apply(freshPlan);
  assert.equal(current.failure, null);
  assert.equal(current.receipt?.verified, true);
  assert.equal(current.receipt?.writes.length, 0);
  assert.deepEqual(f.restored(), []);
  assert.equal(current.observations.some((event) => event.phase === "membership-read" && event.items.some((item) => item.itemId === "replacement-native-B")), true);
  assert.deepEqual(current.history?.result.previous, failedAReference);
  assert.equal(settledA.history?.result.outcome, "read-only-failure", "the old immutable attempt remains failed");
  assert.equal(current.history?.nativeEvidence["TASK-ONE"]?.some((entry) => entry.event.phase === "membership-write-returned" && entry.event.returnedItemId === "actual-returned-item"), true);
  assert.equal(f.returned(), 1);
}));

test("a verified member's deletion uses existing approval/manual holds and explicit auto restoration, not historical physical IDs", async () => fixture(async (f) => {
  const first = await f.commands.apply(await f.commands.plan(REQUEST));
  assert.equal(first.receipt?.verified, true);
  f.memory.remove("project-item", "TASK-ONE");
  for (const foreignEdit of ["approval", "manual"] as const) {
    const result = await f.commands.apply(await f.commands.plan({ ...REQUEST, policy: { ...REQUEST.policy, foreignEdit } }));
    assert.equal(result.failure?.code, "projection_drift");
    assert.equal(result.receipt?.foreignEdits[0]?.change, "deleted");
    assert.equal(result.receipt?.writes.length, 0);
    assert.deepEqual(f.restored(), []);
    assert.equal(f.returned(), 1);
  }
  f.nextReturnedItem("auto-restored-native-B");
  const restored = await f.commands.apply(await f.commands.plan({ ...REQUEST, policy: { ...REQUEST.policy, foreignEdit: "auto" } }));
  assert.equal(restored.failure, null);
  assert.equal(restored.receipt?.verified, true);
  assert.equal(restored.receipt?.foreignEdits[0]?.action, "restored");
  assert.equal(restored.receipt?.writes.length, 1);
  assert.deepEqual(f.restored(), []);
  assert.equal(restored.observations.some((event) => event.phase === "membership-write-returned" && event.returnedItemId === "auto-restored-native-B"), true);
  assert.equal(restored.history?.nativeEvidence["TASK-ONE"]?.some((entry) => entry.event.phase === "membership-write-returned" && entry.event.returnedItemId === "actual-returned-item"), true);
  assert.equal(f.returned(), 2);
}));
