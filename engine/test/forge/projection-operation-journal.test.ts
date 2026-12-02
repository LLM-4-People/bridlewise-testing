/** The real shared apply algorithm supplies every valid receipt in these journal controls. */
import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import nodeTest, { type TestContext } from "node:test";

import { withCurrentNodeRuntimeForFilesystemMechanismTest } from "../../src/filesystem/durable-filesystem-internal.ts";
import { ensureReceiptAuthority, writeImmutableEvidence } from "../../src/filesystem/immutable-receipt.ts";
import { HarnessError } from "../../src/kernel/errors.ts";
import { canonicalHash, canonicalJson } from "../../src/kernel/integrity.ts";
import { PRODUCT_NAME, schemaId } from "../../src/kernel/product-identity.ts";
import { repositoryRegistry, type RepositoryRegistry } from "../../src/workflow/repository-registry.ts";
import { applyProjection, type ProjectionReceipt } from "../../src/workflow/forge/projector/apply.ts";
import type { ProjectMembershipObservation } from "../../src/workflow/forge/projector/github-store.ts";
import { PROJECTION_SCHEMA, type Projection } from "../../src/workflow/forge/projector/model.ts";
import { immutableProjectionJournal, inspectProjectionJournal, type ProjectionJournalHead, type ProjectionOperationInput, type ProjectionOperationJournal, type ProjectionOperationScope } from "../../src/workflow/forge/projector/operation-journal.ts";
import { memoryStore, type MemoryStore } from "./projection-store.ts";
import { withTempDirAsync } from "../support/temp-dir.ts";

const SOURCE = "a".repeat(40);
const SCOPE: ProjectionOperationScope = { repositoryId: 101, repositoryNodeId: "R_fixture", organizationId: "O_fixture", projectId: "PVT_fixture", classes: ["project-item"] };
const ROOT = `${PRODUCT_NAME}/timeline/projections`;
const repository = { id: SCOPE.repositoryId, nodeId: SCOPE.repositoryNodeId, organizationId: SCOPE.organizationId, fullName: "fixture/repository" };
const errorCode = (code: string) => (error: unknown): boolean => error instanceof HarnessError && error.code === code;

function journalTest(name: string, body: (context: TestContext) => Promise<void>): void {
  void nodeTest(name, (context) => withCurrentNodeRuntimeForFilesystemMechanismTest(() => body(context)));
}
function projection(key = "FIRST", number = 1, source = SOURCE): Projection {
  return { schema: PROJECTION_SCHEMA, source, ledger: null, objects: [{ class: "project-item", key, adopt: number, fields: { projectId: SCOPE.projectId, issueKey: key } }] };
}
function input(desired: Projection, previous: ProjectionJournalHead | null = null): ProjectionOperationInput {
  return { scope: SCOPE, projection: desired, observedBeforeDigest: canonicalHash([]), configurationSha256: canonicalHash({ fixture: true }), previous: previous?.reference ?? null, policy: { allowance: 10, foreignEdit: "approval" }, sourceTarget: { localBranch: "public-main", trunk: "main", repository: repository.fullName, remoteUrlSha256: canonicalHash("synthetic accepted remote") }, operator: { label: "fixture-only", assurance: "credential-label-only" } };
}
function receiptOf(head: ProjectionJournalHead): ProjectionReceipt {
  if (head.result.outcome !== "receipt") throw new Error("fixture expected a genuine receipt outcome");
  return head.result.receipt;
}
async function complete(journal: ProjectionOperationJournal, store: MemoryStore, desired: Projection, previous: ProjectionJournalHead | null = null): Promise<ProjectionJournalHead> {
  const pending = journal.begin(input(desired, previous));
  const receipt = await applyProjection(desired, store.store, { allowance: 10, previous: previous?.baseline ?? null, foreignEdit: "approval" });
  assert.equal(receipt.verified, true);
  return journal.finish({ intent: pending.reference, receipt, completion: "apply-attempt-completed" });
}
async function fixture(body: (registry: RepositoryRegistry, journal: ProjectionOperationJournal) => Promise<void>): Promise<void> {
  return withTempDirAsync("projection-operation-journal-", async (root) => {
    const registry = repositoryRegistry(root);
    return body(registry, immutableProjectionJournal(registry));
  });
}
function readEvent(): ProjectMembershipObservation {
  return { phase: "membership-read", purpose: "prewrite", requestedProjectId: SCOPE.projectId, project: { id: SCOPE.projectId, organizationId: SCOPE.organizationId, public: false }, repository,
    sourceFaces: [{ key: "FIRST", number: 1, id: 501, nodeId: "I_first" }], items: [], exhausted: true, semanticComplete: true, failureCode: null };
}

journalTest("inspection of genuine first membership history creates nothing", async () => {
  await withTempDirAsync("projection-operation-inspect-", async (root) => {
    const reader = inspectProjectionJournal(repositoryRegistry(root));
    assert.equal(reader.head(SCOPE), null);
    assert.deepEqual(reader.pending(SCOPE), []);
    assert.deepEqual(readdirSync(root), []);
  });
});

journalTest("full selected D and immutable intent are durable before any apply effect", async () => {
  await fixture(async (registry, journal) => {
    const desired = projection();
    const pending = journal.begin(input(desired));
    assert.equal(journal.head(SCOPE), null);
    assert.deepEqual(journal.pending(SCOPE), [pending]);
    assert.deepEqual(pending.intent.projection, desired);
    assert.equal(pending.intent.desiredDigest, canonicalHash(desired));
    assert.equal(existsSync(join(registry.commonDir, ROOT, pending.reference.path)), true);
    assert.deepEqual(journal.begin(input(desired)), pending);
    assert.deepEqual(journal.observations(pending.reference), []);
  });
});

journalTest("two readers cannot reserve different children of the same predecessor", async () => {
  await fixture(async (registry, first) => {
    const second = immutableProjectionJournal(registry);
    const accepted = first.begin(input(projection()));
    assert.throws(() => second.begin(input(projection("OTHER", 2))), errorCode("projection_operation_pending"));
    assert.deepEqual(first.pending(SCOPE), [accepted]);
    assert.equal(second.head(SCOPE), null);
  });
});

journalTest("real receipts form a linked member baseline without losing unselected members", async () => {
  await fixture(async (_registry, journal) => {
    const store = memoryStore();
    const first = await complete(journal, store, projection());
    const second = await complete(journal, store, projection("SECOND", 2, "b".repeat(40)), first);
    assert.equal(second.result.previous?.sha256, first.reference.sha256);
    assert.deepEqual(Object.keys(receiptOf(second).objects), ["project-item/SECOND"]);
    assert.deepEqual(Object.keys(second.baseline.objects).sort(), ["project-item/FIRST", "project-item/SECOND"]);
    assert.deepEqual(second.contributors["project-item/FIRST"], first.reference);
    assert.deepEqual(second.contributors["project-item/SECOND"], second.reference);
    assert.equal(Object.hasOwn(second.baseline, "schema"), false);
    assert.equal(Object.hasOwn(second.baseline.objects, "issue/FIRST"), false);
    assert.deepEqual(journal.pending(SCOPE), []);
    assert.deepEqual(journal.head(SCOPE), second);
    assert.throws(() => journal.begin(input(projection("THIRD", 3), first)), errorCode("projection_journal_predecessor_changed"));
    // A repeated finish returns its actual older result, not the newest head.
    assert.deepEqual(journal.finish({ intent: first.result.intent, receipt: receiptOf(first), completion: "apply-attempt-completed" }), first);
  });
});

journalTest("returned native ID remains durable across unknown readback and honest readonly settlement", async () => {
  await fixture(async (_registry, journal) => {
    const desired = projection();
    const pending = journal.begin(input(desired));
    journal.observe(pending.reference, readEvent());
    journal.observe(pending.reference, { phase: "membership-write-requested", projectId: SCOPE.projectId, issueKey: "FIRST", requestedIssueNodeId: "I_first", sourceFace: { key: "FIRST", number: 1, id: 501, nodeId: "I_first" }, repository });
    const returned = { phase: "membership-write-returned", projectId: SCOPE.projectId, issueKey: "FIRST", requestedIssueNodeId: "I_first", returnedItemId: "PVTI_known_before_readback" } as const;
    journal.observe(pending.reference, returned);
    assert.equal(journal.pending(SCOPE).length, 1);
    const store = memoryStore();
    const receipt = await applyProjection(desired, { ...store.store, write: async () => { throw new HarnessError("fixture observation only", "projection_read_only"); } }, { allowance: 10, previous: null, foreignEdit: "approval" });
    assert.equal(receipt.verified, false);
    assert.deepEqual(receipt.pending, ["project-item/FIRST"]);
    const settled = journal.finish({ intent: pending.reference, receipt, completion: "observed-read-only" });
    assert.equal(receiptOf(settled).verified, false);
    assert.equal(settled.result.completion, "observed-read-only");
    assert.deepEqual(receiptOf(settled).writes, []);
    assert.deepEqual(receiptOf(settled).pending, ["project-item/FIRST"]);
    assert.equal(settled.result.observations.length, 3);
    assert.equal(settled.nativeEvidence.FIRST?.length, 1);
    assert.equal(settled.nativeEvidence.FIRST?.[0]?.adopt, 1);
    assert.equal(settled.nativeEvidence.FIRST?.[0]?.source, SOURCE);
    assert.deepEqual(settled.nativeEvidence.FIRST?.[0]?.intent, pending.reference);
    assert.equal(settled.nativeEvidence.FIRST?.[0]?.event.phase === "membership-write-returned" && settled.nativeEvidence.FIRST[0].event.returnedItemId, returned.returnedItemId);
    assert.equal(journal.observations(pending.reference).some((record) => record.event.phase === "membership-write-returned" && record.event.returnedItemId === returned.returnedItemId), true);
    assert.equal(journal.begin(input(projection("SECOND", 2, "b".repeat(40)), settled)).intent.projection.source, "b".repeat(40));
  });
});

journalTest("repeated identical observations are retained separately without a fake global clock", async () => {
  await fixture(async (registry, journal) => {
    const pending = journal.begin(input(projection()));
    const first = journal.observe(pending.reference, readEvent());
    const second = journal.observe(pending.reference, readEvent());
    const other = immutableProjectionJournal(registry);
    const third = other.observe(pending.reference, readEvent());
    assert.equal(new Set([first.path, second.path, third.path]).size, 3);
    const events = inspectProjectionJournal(registry).observations(pending.reference);
    assert.equal(events.length, 3);
    const invocations = new Set(events.map((entry) => entry.invocationId));
    assert.equal(invocations.size, 2);
    assert.deepEqual(events.filter((entry) => entry.invocationId === events.find((entry) => entry.ordinal === 2)?.invocationId).map((entry) => entry.ordinal), [1, 2]);
    assert.equal(events.every((entry) => !Object.hasOwn(entry, "timestamp")), true);
  });
});

journalTest("foreign source faces, repository identity, scope refs and payload extensions refuse before append", async () => {
  await fixture(async (_registry, journal) => {
    const pending = journal.begin(input(projection()));
    assert.throws(() => journal.observe(pending.reference, { ...readEvent(), repository: { ...repository, id: 999 } } as unknown as ProjectMembershipObservation), errorCode("projection_journal_observation_mismatch"));
    assert.throws(() => journal.observe(pending.reference, { phase: "membership-write-requested", projectId: SCOPE.projectId, issueKey: "FIRST", requestedIssueNodeId: "I_first", sourceFace: { key: "FIRST", number: 2, id: 501, nodeId: "I_first" }, repository }), errorCode("projection_journal_observation_mismatch"));
    assert.throws(() => journal.observe({ ...pending.reference, scopeKey: "0".repeat(64) }, readEvent()), errorCode("projection_journal_reference_invalid"));
    assert.throws(() => journal.observe(pending.reference, { ...readEvent(), body: "not journal evidence" } as unknown as ProjectMembershipObservation), errorCode("projection_store_observation_invalid"));
    assert.deepEqual(journal.observations(pending.reference), []);
  });
});

journalTest("foreign or broadened receipt fields cannot become a membership baseline", async () => {
  await fixture(async (_registry, journal) => {
    const desired = projection();
    const pending = journal.begin(input(desired));
    const receipt = await applyProjection(desired, memoryStore().store, { allowance: 10, previous: null, foreignEdit: "approval" });
    assert.throws(() => journal.finish({ intent: pending.reference, receipt: { ...receipt, source: "b".repeat(40) }, completion: "apply-attempt-completed" }), errorCode("projection_journal_receipt_mismatch"));
    const broadened: ProjectionReceipt = { ...receipt, objects: { ...receipt.objects, "issue/FIRST": { above: canonicalHash("reporter text") } } };
    assert.throws(() => journal.finish({ intent: pending.reference, receipt: broadened, completion: "apply-attempt-completed" }), errorCode("projection_journal_receipt_mismatch"));
    assert.throws(() => journal.finish({ intent: pending.reference, receipt, completion: "observed-read-only" }), errorCode("projection_journal_receipt_mismatch"));
    assert.equal(journal.pending(SCOPE).length, 1);
    assert.equal(journal.head(SCOPE), null);
  });
});

journalTest("an unlinked predecessor is typed ambiguous, never selected by filename or modification time", async () => {
  await fixture(async (registry, journal) => {
    const authority = ensureReceiptAuthority(registry.commonDir, ROOT);
    const scopeKey = canonicalHash(SCOPE);
    writeImmutableEvidence(authority, { mode: "exclusive-path", path: `scopes/${scopeKey}/intents/${"f".repeat(64)}.json`, contentKind: "canonical-json", bytes: Buffer.from(`${canonicalJson({ orphan: true })}\n`) });
    assert.throws(() => journal.head(SCOPE), errorCode("projection_journal_ambiguous"));
    assert.throws(() => journal.begin(input(projection())), errorCode("projection_journal_ambiguous"));
  });
});

journalTest("completed result bytes and the real predecessor ref are immutable", async () => {
  await fixture(async (registry, journal) => {
    const first = await complete(journal, memoryStore(), projection());
    const path = join(registry.commonDir, ROOT, first.reference.path);
    const bytes = readFileSync(path);
    assert.throws(() => journal.finish({ intent: first.result.intent, receipt: { ...receiptOf(first), observedDigest: canonicalHash("another read") }, completion: "apply-attempt-completed" }), errorCode("projection_journal_successor_conflict"));
    assert.deepEqual(readFileSync(path), bytes);
    assert.deepEqual(journal.head(SCOPE), first);
  });
});

journalTest("a forged persisted readonly success is rejected during ordinary history inspection", async () => {
  await fixture(async (registry, journal) => {
    const desired = projection();
    const pending = journal.begin(input(desired));
    const receipt = await applyProjection(desired, memoryStore().store, { allowance: 10, previous: null, foreignEdit: "approval" });
    const authority = ensureReceiptAuthority(registry.commonDir, ROOT);
    writeImmutableEvidence(authority, { mode: "exclusive-path", path: `scopes/${canonicalHash(SCOPE)}/operations/${pending.intent.key}/result.json`, contentKind: "canonical-json", bytes: Buffer.from(`${canonicalJson({ schemaVersion: schemaId("projection-operation", 1), kind: "result", outcome: "receipt", key: pending.intent.key, scope: SCOPE, intent: pending.reference, previous: null, completion: "observed-read-only", receipt, baseline: receipt.objects, observations: [] })}\n`) });
    assert.throws(() => journal.head(SCOPE), errorCode("projection_journal_receipt_mismatch"));
  });
});

journalTest("orphaned native evidence cannot masquerade as genuine first history", async () => {
  await fixture(async (registry, journal) => {
    const authority = ensureReceiptAuthority(registry.commonDir, ROOT);
    writeImmutableEvidence(authority, { mode: "exclusive-path", path: `scopes/${canonicalHash(SCOPE)}/operations/${"e".repeat(64)}/result.json`, contentKind: "canonical-json", bytes: Buffer.from(`${canonicalJson({ orphan: true })}\n`) });
    assert.throws(() => journal.head(SCOPE), errorCode("projection_journal_ambiguous"));
    assert.throws(() => inspectProjectionJournal(registry).head(SCOPE), errorCode("projection_journal_ambiguous"));
  });
});

journalTest("history inspection refuses corrupted or foreign observation evidence", async () => {
  await fixture(async (registry, journal) => {
    const pending = journal.begin(input(projection()));
    const authority = ensureReceiptAuthority(registry.commonDir, ROOT);
    writeImmutableEvidence(authority, { mode: "content-addressed", namespace: `scopes/${canonicalHash(SCOPE)}/operations/${pending.intent.key}/observations`, extension: ".json", contentKind: "canonical-json", bytes: Buffer.from(`${canonicalJson({ schemaVersion: schemaId("projection-operation", 1), kind: "observation", key: pending.intent.key, intent: pending.reference, invocationId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa", ordinal: 1, event: { ...readEvent(), repository: { ...repository, nodeId: "R_foreign" } } })}\n`) });
    assert.throws(() => journal.head(SCOPE), errorCode("projection_journal_observation_mismatch"));
    assert.throws(() => journal.pending(SCOPE), errorCode("projection_journal_observation_mismatch"));
  });
});

journalTest("an absent journal still validates supplied scope rather than inventing first history", async () => {
  await withTempDirAsync("projection-operation-invalid-scope-", async (root) => {
    const reader = inspectProjectionJournal(repositoryRegistry(root));
    assert.throws(() => reader.head({ ...SCOPE, repositoryId: 0 }), errorCode("projection_journal_invalid"));
    assert.deepEqual(readdirSync(root), []);
  });
});

journalTest("conflicting observations at one invocation ordinal are ambiguous", async () => {
  await fixture(async (registry, journal) => {
    const pending = journal.begin(input(projection()));
    const first = journal.observe(pending.reference, readEvent());
    const record = journal.observations(pending.reference)[0]!;
    const authority = ensureReceiptAuthority(registry.commonDir, ROOT);
    const { reference, ...stored } = record;
    assert.equal(reference.path, first.path);
    writeImmutableEvidence(authority, { mode: "content-addressed", namespace: `scopes/${canonicalHash(SCOPE)}/operations/${pending.intent.key}/observations`, extension: ".json", contentKind: "canonical-json", bytes: Buffer.from(`${canonicalJson({ ...stored, event: { ...readEvent(), purpose: "read" } })}\n`) });
    assert.throws(() => journal.observations(pending.reference), errorCode("projection_journal_ambiguous"));
    assert.throws(() => journal.head(SCOPE), errorCode("projection_journal_ambiguous"));
  });
});

journalTest("a real apply post-write read failure leaves the intent and returned native ID pending", async () => {
  await fixture(async (_registry, journal) => {
    const desired = projection();
    const pending = journal.begin(input(desired));
    const memory = memoryStore();
    let reads = 0;
    const port = {
      read: async (...args: Parameters<typeof memory.store.read>) => {
        reads += 1;
        if (reads === 2) throw new HarnessError("fixture unknown post-write readback", "fixture_readback_unknown");
        return memory.store.read(...args);
      },
      write: async (...args: Parameters<typeof memory.store.write>) => {
        await memory.store.write(...args);
        journal.observe(pending.reference, { phase: "membership-write-returned", projectId: SCOPE.projectId, issueKey: "FIRST", requestedIssueNodeId: "I_first", returnedItemId: "PVTI_returned_before_real_read_failure" });
      },
    };
    await assert.rejects(() => applyProjection(desired, port, { allowance: 10, previous: null, foreignEdit: "approval" }), errorCode("fixture_readback_unknown"));
    assert.equal(reads, 2);
    assert.equal(memory.writes().length, 1);
    assert.deepEqual(journal.pending(SCOPE), [pending]);
    assert.equal(journal.head(SCOPE), null);
    const observations = journal.observations(pending.reference);
    assert.equal(observations.length, 1);
    assert.equal(observations[0]?.event.phase, "membership-write-returned");
    assert.equal(observations[0]?.event.phase === "membership-write-returned" && observations[0].event.returnedItemId, "PVTI_returned_before_real_read_failure");
  });
});

journalTest("a result cannot pin a missing native observation and appear complete", async () => {
  await fixture(async (registry, journal) => {
    const desired = projection();
    const pending = journal.begin(input(desired));
    const receipt = await applyProjection(desired, memoryStore().store, { allowance: 10, previous: null, foreignEdit: "approval" });
    const authority = ensureReceiptAuthority(registry.commonDir, ROOT);
    const prefix = `scopes/${canonicalHash(SCOPE)}/operations/${pending.intent.key}`;
    const missing = { path: `${prefix}/observations/${"f".repeat(64)}.json`, sha256: "f".repeat(64) };
    writeImmutableEvidence(authority, { mode: "exclusive-path", path: `${prefix}/result.json`, contentKind: "canonical-json", bytes: Buffer.from(`${canonicalJson({ schemaVersion: schemaId("projection-operation", 1), kind: "result", outcome: "receipt", key: pending.intent.key, scope: SCOPE, intent: pending.reference, previous: null, completion: "apply-attempt-completed", receipt, baseline: receipt.objects, observations: [missing] })}\n`) });
    assert.throws(() => journal.head(SCOPE), errorCode("projection_journal_reference_invalid"));
  });
});

journalTest("completed intents cannot accept a later phase as if they were current", async () => {
  await fixture(async (_registry, journal) => {
    const first = await complete(journal, memoryStore(), projection());
    assert.throws(() => journal.observe(first.result.intent, readEvent()), errorCode("projection_operation_closed"));
    assert.deepEqual(journal.observations(first.result.intent), []);
  });
});

journalTest("completion refuses an omitted durable native event instead of hiding it", async () => {
  await fixture(async (registry, journal) => {
    const desired = projection();
    const pending = journal.begin(input(desired));
    const observation = journal.observe(pending.reference, { phase: "membership-write-returned", projectId: SCOPE.projectId, issueKey: "FIRST", requestedIssueNodeId: "I_first", returnedItemId: "PVTI_must_not_disappear" });
    const receipt = await applyProjection(desired, memoryStore().store, { allowance: 10, previous: null, foreignEdit: "approval" });
    const authority = ensureReceiptAuthority(registry.commonDir, ROOT);
    const prefix = `scopes/${canonicalHash(SCOPE)}/operations/${pending.intent.key}`;
    writeImmutableEvidence(authority, { mode: "exclusive-path", path: `${prefix}/result.json`, contentKind: "canonical-json", bytes: Buffer.from(`${canonicalJson({ schemaVersion: schemaId("projection-operation", 1), kind: "result", outcome: "receipt", key: pending.intent.key, scope: SCOPE, intent: pending.reference, previous: null, completion: "apply-attempt-completed", receipt, baseline: receipt.objects, observations: [] })}\n`) });
    assert.equal(existsSync(join(registry.commonDir, ROOT, observation.path)), true);
    assert.throws(() => journal.head(SCOPE), errorCode("projection_journal_reference_invalid"));
  });
});

journalTest("native item continuity survives a later unselected operation and source adoption changes", async () => {
  await fixture(async (_registry, journal) => {
    const desired = projection();
    const pending = journal.begin(input(desired));
    journal.observe(pending.reference, { phase: "membership-write-returned", projectId: SCOPE.projectId, issueKey: "FIRST", requestedIssueNodeId: "I_first", returnedItemId: "PVTI_original_unknown" });
    const empty = memoryStore();
    const receipt = await applyProjection(desired, { ...empty.store, write: async () => { throw new HarnessError("fixture readonly", "projection_read_only"); } }, { allowance: 10, previous: null, foreignEdit: "approval" });
    const first = journal.finish({ intent: pending.reference, receipt, completion: "observed-read-only" });
    assert.deepEqual(first.baseline.objects, {});
    const second = await complete(journal, memoryStore(), projection("SECOND", 2, "b".repeat(40)), first);
    assert.deepEqual(second.nativeEvidence.FIRST, first.nativeEvidence.FIRST);
    const changed = journal.begin(input(projection("FIRST", 3, "c".repeat(40)), second));
    assert.equal(changed.intent.projection.objects[0]?.adopt, 3);
    // Current host/store decides applicability; historical evidence is never rewritten to the new adoption.
    assert.equal(journal.head(SCOPE)?.nativeEvidence.FIRST?.[0]?.adopt, 1);
    assert.equal(journal.head(SCOPE)?.nativeEvidence.FIRST?.[0]?.projectId, SCOPE.projectId);
  });
});

journalTest("actual receipts cannot contradict immutable allowance or foreign-edit policy", async () => {
  await fixture(async (_registry, journal) => {
    const desired = projection();
    const pending = journal.begin({ ...input(desired), policy: { allowance: 0, foreignEdit: "manual" } });
    const wrong = await applyProjection(desired, memoryStore().store, { allowance: 10, previous: null, foreignEdit: "approval" });
    assert.equal(wrong.writes.length, 1);
    assert.throws(() => journal.finish({ intent: pending.reference, receipt: wrong, completion: "apply-attempt-completed" }), errorCode("projection_journal_receipt_mismatch"));
    const genuineFailed = await applyProjection(desired, memoryStore().store, { allowance: 0, previous: null, foreignEdit: "manual" });
    assert.equal(genuineFailed.verified, false);
    assert.deepEqual(genuineFailed.writes, []);
    assert.equal(receiptOf(journal.finish({ intent: pending.reference, receipt: genuineFailed, completion: "apply-attempt-completed" })).verified, false);
  });
  await fixture(async (_registry, journal) => {
    const desired = projection();
    const pending = journal.begin({ ...input(desired), policy: { allowance: 10, foreignEdit: "manual" } });
    const memory = memoryStore();
    const previous = await applyProjection(desired, memory.store, { allowance: 10, previous: null, foreignEdit: "approval" });
    memory.edit("project-item", "FIRST", { issueKey: "foreign-field-edit" });
    const wrong = await applyProjection(desired, memory.store, { allowance: 10, previous, foreignEdit: "approval" });
    assert.equal(wrong.foreignEdits.length, 1);
    assert.equal(wrong.foreignEdits[0]?.mode, "approval");
    assert.throws(() => journal.finish({ intent: pending.reference, receipt: wrong, completion: "apply-attempt-completed" }), errorCode("projection_journal_receipt_mismatch"));
    const genuineFailed = await applyProjection(desired, memory.store, { allowance: 10, previous, foreignEdit: "manual" });
    assert.equal(genuineFailed.foreignEdits[0]?.mode, "manual");
    assert.equal(receiptOf(journal.finish({ intent: pending.reference, receipt: genuineFailed, completion: "apply-attempt-completed" })).verified, false);
  });
});

journalTest("an actual readonly initial-read failure ends the attempt without a fabricated receipt", async () => {
  await fixture(async (_registry, journal) => {
    const first = await complete(journal, memoryStore(), projection());
    const desired = projection("SECOND", 2, "b".repeat(40));
    const pending = journal.begin(input(desired, first));
    journal.observe(pending.reference, { phase: "membership-write-returned", projectId: SCOPE.projectId, issueKey: "SECOND", requestedIssueNodeId: "I_second", returnedItemId: "PVTI_original_unknown_second" });
    let writes = 0;
    let caught: unknown;
    try {
      await applyProjection(desired, { read: async () => { throw new HarnessError("fixture private upstream message", "projection_store_member_changed"); }, write: async () => { writes += 1; } }, { allowance: 10, previous: first.baseline, foreignEdit: "approval" });
    } catch (error) { caught = error; }
    assert.equal(errorCode("projection_store_member_changed")(caught), true);
    assert.equal(writes, 0);
    if (!(caught instanceof HarnessError)) throw new Error("fixture expected the actual typed read refusal");
    const failure = journal.finishFailure({ intent: pending.reference, failure: { code: caught.code } });
    assert.equal(failure.result.outcome, "read-only-failure");
    assert.equal(Object.hasOwn(failure.result, "receipt"), false);
    assert.equal(Object.hasOwn(failure.result, "verified"), false);
    assert.equal(Object.hasOwn(failure.result, "observedDigest"), false);
    assert.deepEqual(failure.baseline, first.baseline);
    assert.deepEqual(failure.contributors, first.contributors);
    assert.equal(failure.nativeEvidence.SECOND?.[0]?.event.phase, "membership-write-returned");
    assert.equal(canonicalJson(failure).includes("fixture private upstream message"), false);
    assert.deepEqual(journal.pending(SCOPE), []);
    assert.deepEqual(journal.head(SCOPE), failure);
    assert.equal(journal.begin(input(projection("THIRD", 3, "c".repeat(40)), failure)).intent.projection.objects[0]?.key, "THIRD");
  });
});

journalTest("readonly failure retention accepts only the code, never upstream messages or details", async () => {
  await fixture(async (_registry, journal) => {
    const pending = journal.begin(input(projection()));
    assert.throws(() => journal.finishFailure({ intent: pending.reference, failure: { code: "contains whitespace" } }), errorCode("projection_journal_invalid"));
    assert.throws(() => journal.finishFailure({ intent: pending.reference, failure: { code: "projection_read_only", message: "private body" } as { code: string } }), errorCode("projection_journal_invalid"));
    assert.equal(journal.head(SCOPE), null);
    assert.equal(journal.pending(SCOPE).length, 1);
  });
});

journalTest("valid owner-published observations remain readable while unknown namespace entries refuse", async () => {
  for (const misplaced of ["unexpected.json", "sha256/unexpected.json", "unexpected/child.json", "sha256/unexpected/child.json"]) {
    await fixture(async (registry, journal) => {
      const pending = journal.begin(input(projection()));
      const published = journal.observe(pending.reference, readEvent());
      assert.deepEqual(journal.observations(pending.reference).map((entry) => entry.reference), [published]);
      const authority = ensureReceiptAuthority(registry.commonDir, ROOT);
      const namespace = `scopes/${canonicalHash(SCOPE)}/operations/${pending.intent.key}/observations`;
      const path = `${namespace}/${misplaced}`;
      writeImmutableEvidence(authority, { mode: "exclusive-path", path, contentKind: "canonical-json", bytes: Buffer.from(`${canonicalJson({ unrelated: true })}\n`) });
      assert.throws(() => journal.observations(pending.reference), errorCode("projection_journal_invalid"));
      assert.throws(() => journal.head(SCOPE), errorCode("projection_journal_invalid"));
    });
  }
});

journalTest("an owner address-directory filename cannot hide different observation bytes", async () => {
  await fixture(async (registry, journal) => {
    const pending = journal.begin(input(projection()));
    const published = journal.observe(pending.reference, readEvent());
    assert.equal(journal.observations(pending.reference).length, 1);
    const authority = ensureReceiptAuthority(registry.commonDir, ROOT);
    const namespace = `scopes/${canonicalHash(SCOPE)}/operations/${pending.intent.key}/observations`;
    const wrong = writeImmutableEvidence(authority, { mode: "exclusive-path", path: `${namespace}/sha256/${"f".repeat(64)}.json`, contentKind: "canonical-json", bytes: Buffer.from(`${canonicalJson({ unrelated: true })}\n`) });
    assert.notEqual(wrong.sha256, "f".repeat(64));
    assert.notEqual(published.path, wrong.path);
    assert.throws(() => journal.observations(pending.reference), errorCode("projection_journal_reference_invalid"));
  });
});
