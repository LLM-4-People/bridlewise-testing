/**
 * Durable membership-projection history in the repository's existing timeline.
 *
 * The immutable intent IS the exclusive successor slot of its predecessor.
 * There is no mutable head, clock ordering or second atomic-file writer. A
 * file's creation is durable local evidence, not mutation/agent admission:
 * the normal host still owns its source, identity and current-state gates.
 */
import { z } from "zod";

import { ensureReceiptAuthority, inspectReceiptAuthority, isPendingReceiptEntry, listReceiptNamespaceEntries, readImmutableEvidence, writeImmutableEvidence, type ReceiptAuthority } from "../../../filesystem/immutable-receipt.ts";
import { GIT_OBJECT_NAME } from "../../../git/git-port.ts";
import { HarnessError } from "../../../kernel/errors.ts";
import { canonicalHash, canonicalJson, deepFreeze, randomUuid, sha256, sha256HexSchema } from "../../../kernel/integrity.ts";
import { parseJsonExact } from "../../../kernel/json-integrity.ts";
import { compareUtf8Bytes } from "../../../kernel/ordered.ts";
import { PRODUCT_NAME, schemaId } from "../../../kernel/product-identity.ts";
import type { RepositoryRegistry } from "../../repository-registry.ts";
import { FOREIGN_EDIT_MODES, parseProjectionReceipt, type ProjectionBaseline, type ProjectionReceipt } from "./apply.ts";
import { parseProjectMembershipObservation, type ProjectMembershipObservation } from "./github-store.ts";
import { FIELD_PHASES, PROJECTION_SCHEMA, type Projection } from "./model.ts";

const JOURNAL_SCHEMA = schemaId("projection-operation", 1);
const text = z.string().min(1);
const nativeCommit = z.string().regex(GIT_OBJECT_NAME);
const safePositiveInteger = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const fieldsSchema = z.record(z.string(), z.record(z.string(), sha256HexSchema));
const referenceSchema = z.strictObject({ path: text, sha256: sha256HexSchema });
const scopeSchema = z.strictObject({
  repositoryId: safePositiveInteger,
  repositoryNodeId: text,
  organizationId: text,
  projectId: text,
  classes: z.tuple([z.literal("project-item")]).readonly(),
});
const memberSchema = z.strictObject({
  class: z.literal("project-item"), key: text, adopt: safePositiveInteger,
  fields: z.strictObject({ projectId: text, issueKey: text }),
});
const selectedProjectionSchema = z.strictObject({
  schema: z.literal(PROJECTION_SCHEMA), source: nativeCommit, ledger: nativeCommit.nullable(),
  objects: z.array(memberSchema).min(1),
});
const operatorSchema = z.discriminatedUnion("assurance", [
  z.strictObject({ label: text, assurance: z.literal("credential-label-only") }),
  z.strictObject({ label: text, assurance: z.literal("caller-supplied-native-api-observation"), actor: z.strictObject({ id: safePositiveInteger, type: text }) }),
]);
const policySchema = z.strictObject({ foreignEdit: z.enum(FOREIGN_EDIT_MODES), allowance: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER) });
const intentSchema = z.strictObject({
  schemaVersion: z.literal(JOURNAL_SCHEMA), kind: z.literal("intent"), key: sha256HexSchema,
  scope: scopeSchema, projection: selectedProjectionSchema,
  desiredDigest: sha256HexSchema, observedBeforeDigest: sha256HexSchema,
  configurationSha256: sha256HexSchema, previous: referenceSchema.nullable(),
  policy: policySchema, operator: operatorSchema,
  sourceTarget: z.strictObject({ localBranch: text, trunk: text, repository: text, remoteUrlSha256: sha256HexSchema }),
});
const intentReferenceSchema = referenceSchema.extend({ key: sha256HexSchema, scopeKey: sha256HexSchema });
const failureSchema = z.strictObject({ code: z.string().regex(/^[a-z][a-z0-9_]*$/u) });
const resultBaseSchema = z.strictObject({
  schemaVersion: z.literal(JOURNAL_SCHEMA), kind: z.literal("result"), key: sha256HexSchema,
  scope: scopeSchema, intent: intentReferenceSchema, previous: referenceSchema.nullable(),
  baseline: fieldsSchema, observations: z.array(referenceSchema),
});
const resultSchema = z.discriminatedUnion("outcome", [
  resultBaseSchema.extend({ outcome: z.literal("receipt"), completion: z.enum(["apply-attempt-completed", "observed-read-only"]), receipt: z.unknown() }),
  resultBaseSchema.extend({ outcome: z.literal("read-only-failure"), completion: z.literal("observed-read-only"), failure: failureSchema }),
]);

const observationSchema = z.strictObject({
  schemaVersion: z.literal(JOURNAL_SCHEMA), kind: z.literal("observation"), key: sha256HexSchema,
  intent: intentReferenceSchema, invocationId: z.uuid(), ordinal: safePositiveInteger, event: z.unknown(),
});

export type ProjectionOperationScope = Readonly<z.infer<typeof scopeSchema>>;
export type ProjectionJournalReference = Readonly<z.infer<typeof referenceSchema>>;
export type ProjectionIntentReference = Readonly<z.infer<typeof intentReferenceSchema>>;
export type ProjectionOperationIntent = Readonly<Omit<z.infer<typeof intentSchema>, "projection"> & { projection: Projection }>;
export type ProjectionOperationInput = Readonly<Omit<ProjectionOperationIntent, "schemaVersion" | "kind" | "key" | "desiredDigest">>;
type ProjectionResultBase = z.infer<typeof resultBaseSchema>;
type ProjectionResultOutcome =
  | Readonly<{ outcome: "receipt"; completion: "apply-attempt-completed" | "observed-read-only"; receipt: ProjectionReceipt }>
  | Readonly<{ outcome: "read-only-failure"; completion: "observed-read-only"; failure: Readonly<{ code: string }> }>;
export type ProjectionOperationResult = Readonly<ProjectionResultBase & ProjectionResultOutcome>;
export type ProjectionNativeMembershipEvidence = Readonly<{
  intent: ProjectionIntentReference;
  observation: ProjectionJournalReference;
  source: string;
  adopt: number;
  projectId: string;
  event: Extract<ProjectMembershipObservation, { phase: "membership-write-returned" | "membership-reused" }>;
}>;
export type ProjectionNativeEvidence = Readonly<Record<string, readonly ProjectionNativeMembershipEvidence[]>>;
export type ProjectionJournalHead = Readonly<{
  reference: ProjectionJournalReference;
  result: ProjectionOperationResult;
  /** Derived from real selected receipts; never a fabricated full-issue receipt. */
  baseline: ProjectionBaseline;
  contributors: Readonly<Record<string, ProjectionJournalReference>>;
  /** Real returned/reused native IDs across selections, including attempts with no field baseline. */
  nativeEvidence: ProjectionNativeEvidence;
}>;
export type ProjectionJournalObservation = Readonly<Omit<z.infer<typeof observationSchema>, "event"> & {
  reference: ProjectionJournalReference;
  event: ProjectMembershipObservation;
}>;
export type PendingProjectionOperation = Readonly<{ reference: ProjectionIntentReference; intent: ProjectionOperationIntent }>;
export type ProjectionOperationFinish = Readonly<{
  intent: ProjectionIntentReference;
  receipt: ProjectionReceipt;
  completion: ProjectionOperationResult["completion"];
}>;
export type ProjectionOperationFailure = Readonly<{ intent: ProjectionIntentReference; failure: Readonly<{ code: string }> }>;
export type ProjectionOperationJournal = Readonly<{
  head: (scope: ProjectionOperationScope) => ProjectionJournalHead | null;
  pending: (scope: ProjectionOperationScope) => readonly PendingProjectionOperation[];
  begin: (input: ProjectionOperationInput) => PendingProjectionOperation;
  observations: (intent: ProjectionIntentReference) => readonly ProjectionJournalObservation[];
  observe: (intent: ProjectionIntentReference, event: ProjectMembershipObservation) => ProjectionJournalReference;
  finish: (input: ProjectionOperationFinish) => ProjectionJournalHead;
  finishFailure: (input: ProjectionOperationFailure) => ProjectionJournalHead;
}>;

type Stored<T> = Readonly<{ reference: ProjectionJournalReference; value: T }>;
type History = Readonly<{ head: ProjectionJournalHead | null; pending: readonly PendingProjectionOperation[] }>;

export function refuse(code: string, message: string): never {
  throw new HarnessError(message, code);
}
function parsed<T>(schema: z.ZodType<T>, value: unknown): T {
  const answer = schema.safeParse(value);
  if (!answer.success) refuse("projection_journal_invalid", "A projection history record has another contract.");
  return answer.data;
}
function isMissing(error: unknown): boolean {
  return error instanceof HarnessError && ["receipt_file_missing", "receipt_parent_missing"].includes(error.code);
}
function equal(left: unknown, right: unknown): boolean {
  return canonicalJson(left) === canonicalJson(right);
}
function scopeKey(scope: ProjectionOperationScope): string {
  return canonicalHash(parsed(scopeSchema, scope));
}
function intentsPath(scope: ProjectionOperationScope): string {
  return `scopes/${scopeKey(scope)}/intents`;
}
function intentPath(scope: ProjectionOperationScope, previous: ProjectionJournalReference | null): string {
  return `${intentsPath(scope)}/${previous?.sha256 ?? "genesis"}.json`;
}
function operationsPath(scope: ProjectionOperationScope): string {
  return `scopes/${scopeKey(scope)}/operations`;
}
function resultPath(scope: ProjectionOperationScope, key: string): string {
  return `${operationsPath(scope)}/${parsed(sha256HexSchema, key)}/result.json`;
}
function intentKey(intent: Omit<ProjectionOperationIntent, "key">): string {
  return canonicalHash(intent);
}
function intentReference(path: string, digest: string, intent: ProjectionOperationIntent): ProjectionIntentReference {
  return deepFreeze({ path, sha256: digest, key: intent.key, scopeKey: scopeKey(intent.scope) });
}
function validateIntent(value: unknown): ProjectionOperationIntent {
  const intent = parsed(intentSchema, value);
  const { key, ...core } = intent;
  const keys = intent.projection.objects.map((object) => object.key);
  if (key !== intentKey(core) || intent.desiredDigest !== canonicalHash(intent.projection) || new Set(keys).size !== keys.length ||
      intent.projection.objects.some((object) => object.fields.projectId !== intent.scope.projectId || object.fields.issueKey !== object.key)) {
    refuse("projection_journal_invalid", "A projection intent has inconsistent scope, source membership or digest.");
  }
  return deepFreeze(intent);
}
function validatedResult(value: unknown): ProjectionOperationResult {
  const result = parsed(resultSchema, value);
  return deepFreeze(result.outcome === "receipt" ? { ...result, receipt: parseProjectionReceipt(result.receipt) } : result);
}
function selectedReceipt(intent: ProjectionOperationIntent, receipt: ProjectionReceipt): void {
  const keys = new Set(intent.projection.objects.map((object) => object.key));
  const ids = new Set([...keys].map((key) => `project-item/${key}`));
  const scoped = (object: Readonly<{ class?: string; key?: string }>): boolean => object.class === undefined && object.key === undefined || object.class === "project-item" && object.key !== undefined && keys.has(object.key);
  if (receipt.source !== intent.projection.source || receipt.ledger !== intent.projection.ledger || receipt.digest !== intent.desiredDigest ||
      receipt.writes.length > intent.policy.allowance || receipt.foreignEdits.some((edit) => edit.mode !== intent.policy.foreignEdit) ||
      Object.keys(receipt.objects).some((key) => !ids.has(key)) || receipt.pending.some((key) => !ids.has(key)) ||
      receipt.orphans.some((key) => !key.startsWith("project-item/")) ||
      [...receipt.writes, ...receipt.refusals, ...receipt.unverified, ...receipt.foreignEdits, ...receipt.proposals].some((object) => !scoped(object))) {
    refuse("projection_journal_receipt_mismatch", "A receipt describes another selected projection or an unrelated class.");
  }
  const fields = new Set(Object.keys(FIELD_PHASES["project-item"]));
  if (Object.values(receipt.objects).some((object) => Object.keys(object).some((field) => !fields.has(field))) ||
      receipt.writes.some((write) => write.fields.some((field) => !fields.has(field))) ||
      receipt.foreignEdits.some((edit) => edit.fields.some((field) => !fields.has(field))) ||
      receipt.unverified.some((entry) => !fields.has(entry.field)) ||
      receipt.proposals.some((proposal) => proposal.change === "edited" && Object.keys(proposal.fields).some((field) => !fields.has(field)))) {
    refuse("projection_journal_receipt_mismatch", "A membership receipt cannot own issue text or manual Project fields.");
  }
}

/** Existing immutable receipt IO is the sole writer and path-identity owner. */
export function immutableProjectionJournal(registry: RepositoryRegistry): ProjectionOperationJournal {
  const authority = ensureReceiptAuthority(registry.commonDir, journalRoot());
  const invocationId = randomUuid();
  let observationOrdinal = 0;
  const read = (path: string): Stored<unknown> | null => readRecord(authority, path);
  const history = (scope: ProjectionOperationScope): History => readHistory(authority, parsed(scopeSchema, scope));
  const currentIntent = (reference: ProjectionIntentReference): PendingProjectionOperation => readIntentReference(authority, reference);
  const finishResult = (supplied: ProjectionIntentReference, outcome: ProjectionResultOutcome): ProjectionJournalHead => {
    const { intent, reference } = currentIntent(supplied);
    if (outcome.outcome === "receipt") {
      selectedReceipt(intent, outcome.receipt);
      if (outcome.completion === "observed-read-only" && outcome.receipt.writes.length > 0) refuse("projection_journal_receipt_mismatch", "A read-only settlement cannot claim completed store writes.");
    }
    const state = history(intent.scope);
    const existing = read(resultPath(intent.scope, intent.key));
    const previous = intent.previous === null ? null : readResultReference(authority, intent.scope, intent.previous);
    const baseline = { ...(previous?.value.baseline ?? {}), ...(outcome.outcome === "receipt" ? outcome.receipt.objects : {}) };
    const result = validatedResult({ schemaVersion: JOURNAL_SCHEMA, kind: "result", key: intent.key, scope: intent.scope, intent: reference, previous: intent.previous, ...outcome, baseline, observations: readObservations(authority, reference).map((record) => record.reference) });
    if (existing === null && (state.pending.length !== 1 || !equal(state.pending[0]!.reference, reference))) refuse("projection_journal_predecessor_changed", "Only the current claimed successor may finish.");
    const written = writeExclusive(authority, resultPath(intent.scope, intent.key), result);
    const completed = history(intent.scope).head;
    if (completed === null) refuse("projection_journal_invalid", "A completed projection result is absent from its history.");
    if (completed.result.key === intent.key) return completed;
    return headForResult(authority, intent.scope, readResultReference(authority, intent.scope, written));
  };
  return Object.freeze({
    head: (scope) => history(scope).head,
    pending: (scope) => history(scope).pending,
    begin(input) {
      const core = parsed(intentSchema.omit({ key: true }), { ...input, schemaVersion: JOURNAL_SCHEMA, kind: "intent", desiredDigest: canonicalHash(input.projection) });
      const intent = validateIntent({ ...core, key: intentKey(core) });
      const state = history(intent.scope);
      const previous = state.head?.reference ?? null;
      if (!equal(previous, intent.previous)) refuse("projection_journal_predecessor_changed", "The projection predecessor changed; observe and plan the current head.");
      if (state.pending.length > 0 && !equal(state.pending[0]!.intent, intent)) refuse("projection_operation_pending", "An existing projection intent needs ordinary observation or resume before another successor.");
      const path = intentPath(intent.scope, previous);
      const written = writeExclusive(authority, path, intent);
      return deepFreeze({ reference: intentReference(path, written.sha256, intent), intent });
    },
    observations: (reference) => {
      const { intent } = currentIntent(reference);
      readHistory(authority, intent.scope, false);
      return readObservations(authority, reference);
    },
    observe(reference, supplied) {
      const { intent } = currentIntent(reference);
      // The host's begin/finish audit validates all prior event payloads. Each
      // native phase needs the exact current immutable claim and linked history
      // metadata, not another decode of every historical/growing observation.
      const state = readHistory(authority, intent.scope, false);
      if (state.pending.length !== 1 || !equal(state.pending[0]!.reference, reference)) refuse("projection_operation_closed", "Only the current unfinished intent may append native observations.");
      const event = parseProjectMembershipObservation(supplied);
      validateObservation(intent, event);
      return writeRecord(authority, { mode: "content-addressed", namespace: `${operationsPath(intent.scope)}/${intent.key}/observations`, extension: ".json" }, {
        schemaVersion: JOURNAL_SCHEMA, kind: "observation", key: intent.key, intent: reference, invocationId, ordinal: ++observationOrdinal, event,
      });
    },
    finish: (input) => finishResult(input.intent, { outcome: "receipt", completion: input.completion, receipt: parseProjectionReceipt(input.receipt) }),
    // A real read refusal can end an observation-only attempt without ever
    // producing an apply receipt. Preserve that fact instead of inventing one.
    finishFailure: (input) => finishResult(input.intent, { outcome: "read-only-failure", completion: "observed-read-only", failure: parsed(failureSchema, input.failure) }),
  });
}

/** Read-only history inspection creates no authority directory on a genuine first run. */
export function inspectProjectionJournal(registry: RepositoryRegistry): Pick<ProjectionOperationJournal, "head" | "pending" | "observations"> {
  const history = (supplied: ProjectionOperationScope): History => {
    const scope = parsed(scopeSchema, supplied);
    let authority;
    try { authority = inspectReceiptAuthority(registry.commonDir, journalRoot()); }
    catch (error) { if (isMissing(error)) return { head: null, pending: [] }; throw error; }
    return readHistory(authority, scope);
  };
  return Object.freeze({
    head: (scope) => history(scope).head,
    pending: (scope) => history(scope).pending,
    observations: (reference) => {
      const authority = inspectReceiptAuthority(registry.commonDir, journalRoot());
      const { intent } = readIntentReference(authority, reference);
      readHistory(authority, intent.scope, false);
      return readObservations(authority, reference);
    },
  });
}
function journalRoot(): string {
  return `${PRODUCT_NAME}/timeline/projections`;
}
function validIntentName(name: string): boolean {
  return name === "genesis.json" || name.endsWith(".json") && sha256HexSchema.safeParse(name.slice(0, -5)).success;
}

function writeRecord(authority: ReceiptAuthority, destination: Readonly<{ mode: "exclusive-path"; path: string }> | Readonly<{ mode: "content-addressed"; namespace: string; extension: string }>, value: unknown): ProjectionJournalReference {
  const write = writeImmutableEvidence(authority, { ...destination, bytes: Buffer.from(`${canonicalJson(value)}\n`), contentKind: "canonical-json" });
  return deepFreeze({ path: write.path, sha256: write.sha256 });
}
function readRecord(authority: ReceiptAuthority, path: string): Stored<unknown> | null {
  let bytes: Buffer;
  try { bytes = readImmutableEvidence(authority, path, "canonical-json"); }
  catch (error) { if (isMissing(error)) return null; throw error; }
  const value = parseJsonExact(bytes.toString("utf8"));
  if (value === undefined) refuse("projection_journal_invalid", "A canonical projection record cannot be decoded.");
  return { reference: { path, sha256: sha256(bytes) }, value: value.value };
}
function writeExclusive(authority: ReceiptAuthority, path: string, value: unknown): ProjectionJournalReference {
  try { return writeRecord(authority, { mode: "exclusive-path", path }, value); }
  catch (error) {
    if (!(error instanceof HarnessError) || error.code !== "receipt_path_exists") throw error;
    const existing = readRecord(authority, path);
    if (existing === null || !equal(existing.value, value)) refuse("projection_journal_successor_conflict", "Another immutable projection record already owns this predecessor or result.");
    return existing.reference;
  }
}
function readIntentReference(authority: ReceiptAuthority, supplied: ProjectionIntentReference): PendingProjectionOperation {
  const reference = parsed(intentReferenceSchema, supplied);
  const stored = readRecord(authority, reference.path);
  if (stored === null || stored.reference.sha256 !== reference.sha256) refuse("projection_journal_reference_invalid", "The projection intent reference does not match immutable bytes.");
  const intent = validateIntent(stored.value);
  if (reference.key !== intent.key || reference.scopeKey !== scopeKey(intent.scope) || reference.path !== intentPath(intent.scope, intent.previous)) refuse("projection_journal_reference_invalid", "The projection intent names another scope or predecessor slot.");
  return deepFreeze({ reference, intent });
}
function readResultReference(authority: ReceiptAuthority, scope: ProjectionOperationScope, supplied: ProjectionJournalReference, observations?: readonly ProjectionJournalObservation[]): Stored<ProjectionOperationResult> {
  const reference = parsed(referenceSchema, supplied);
  const stored = readRecord(authority, reference.path);
  if (stored === null || stored.reference.sha256 !== reference.sha256) refuse("projection_journal_reference_invalid", "The projection result reference does not match immutable bytes.");
  const result = validatedResult(stored.value);
  if (!equal(result.scope, scope) || reference.path !== resultPath(result.scope, result.key)) refuse("projection_journal_reference_invalid", "The projection result belongs to another native scope.");
  const { intent } = readIntentReference(authority, result.intent);
  if (new Set(result.observations.map((reference) => reference.path)).size !== result.observations.length || observations !== undefined && (result.observations.length !== observations.length || result.observations.some((reference) => !observations.some((observation) => equal(observation.reference, reference))))) refuse("projection_journal_reference_invalid", "A completed result lost or changed its pinned native observation evidence.");
  if (result.outcome === "receipt") {
    selectedReceipt(intent, result.receipt);
    if (result.completion === "observed-read-only" && result.receipt.writes.length > 0) refuse("projection_journal_receipt_mismatch", "A read-only settlement cannot claim completed store writes.");
  }
  if (result.key !== intent.key || !equal(result.previous, intent.previous) || !equal(result.scope, intent.scope)) refuse("projection_journal_invalid", "A projection result has no matching immutable intent.");
  return { reference: stored.reference, value: result };
}
function intentEntries(authority: ReceiptAuthority, scope: ProjectionOperationScope): readonly string[] {
  let entries;
  try { entries = listReceiptNamespaceEntries(authority, intentsPath(scope)); }
  catch (error) { if (isMissing(error)) return []; throw error; }
  return entries.filter((entry) => !isPendingReceiptEntry(entry.name)).map((entry) => {
    if (entry.kind !== "file" || !validIntentName(entry.name)) refuse("projection_journal_invalid", "A projection scope contains an unexpected immutable intent entry.");
    return `${intentsPath(scope)}/${entry.name}`;
  });
}
function readHistory(authority: ReceiptAuthority, scope: ProjectionOperationScope, inspectObservations = true): History {
  const remaining = new Set(intentEntries(authority, scope));
  const cursor: { head: ProjectionJournalHead | null } = { head: null };
  const pending: PendingProjectionOperation[] = [];
  const seen = new Set<string>();
  const completedKeys = new Set<string>();
  for (let path = intentPath(scope, null); remaining.has(path); path = intentPath(scope, cursor.head?.reference ?? null)) {
    remaining.delete(path);
    const stored = readRecord(authority, path);
    if (stored === null) refuse("projection_journal_reference_invalid", "An enumerated immutable intent disappeared.");
    const intent = validateIntent(stored.value);
    if (!equal(intent.scope, scope) || path !== intentPath(scope, intent.previous) || !equal(intent.previous, cursor.head?.reference ?? null) || seen.has(intent.key)) refuse("projection_journal_ambiguous", "Projection history has a foreign, cyclic or inconsistent predecessor.");
    seen.add(intent.key);
    const reference = intentReference(path, stored.reference.sha256, intent);
    const observations = inspectObservations ? readObservations(authority, reference) : undefined;
    const result = readRecord(authority, resultPath(intent.scope, intent.key));
    if (result === null) { pending.push({ reference, intent }); break; }
    const checked = readResultReference(authority, scope, result.reference, observations);
    completedKeys.add(intent.key);
    const baseline: ProjectionBaseline["objects"] = { ...(cursor.head?.baseline.objects ?? {}), ...(checked.value.outcome === "receipt" ? checked.value.receipt.objects : {}) };
    if (!equal(checked.value.baseline, baseline)) refuse("projection_journal_invalid", "A projection baseline is not derived from its real predecessors.");
    const contributors: Record<string, ProjectionJournalReference> = { ...(cursor.head?.contributors ?? {}) };
    for (const key of Object.keys(checked.value.outcome === "receipt" ? checked.value.receipt.objects : {})) contributors[key] = checked.reference;
    cursor.head = deepFreeze({ reference: checked.reference, result: checked.value, baseline: { objects: baseline }, contributors,
      nativeEvidence: extendNativeEvidence(cursor.head?.nativeEvidence ?? {}, reference, intent, observations ?? []),
    });
  }
  if (remaining.size > 0) refuse("projection_journal_ambiguous", "Projection history has an unlinked immutable predecessor or fork.");
  validateOperationNamespaces(authority, scope, seen, completedKeys);
  return deepFreeze({ head: cursor.head, pending });
}
function validateOperationNamespaces(authority: ReceiptAuthority, scope: ProjectionOperationScope, linkedKeys: ReadonlySet<string>, completedKeys: ReadonlySet<string>): void {
  try {
    for (const entry of listReceiptNamespaceEntries(authority, `scopes/${scopeKey(scope)}`)) {
      if (isPendingReceiptEntry(entry.name)) continue;
      if (!(entry.kind === "directory" && ["intents", "operations"].includes(entry.name))) refuse("projection_journal_invalid", "A projection scope contains an unexpected history entry.");
    }
  } catch (error) {
    if (!isMissing(error)) throw error;
    if (linkedKeys.size > 0) refuse("projection_journal_reference_invalid", "An enumerated projection scope disappeared.");
  }
  let entries;
  try { entries = listReceiptNamespaceEntries(authority, operationsPath(scope)); }
  catch (error) {
    if (!isMissing(error)) throw error;
    if (completedKeys.size > 0) refuse("projection_journal_reference_invalid", "Completed projection evidence disappeared.");
    return;
  }
  for (const entry of entries) {
    if (isPendingReceiptEntry(entry.name)) continue;
    if (entry.kind !== "directory" || !sha256HexSchema.safeParse(entry.name).success || !linkedKeys.has(entry.name)) refuse("projection_journal_ambiguous", "Projection evidence has no linked immutable intent; missing history cannot become a first run.");
    for (const child of listReceiptNamespaceEntries(authority, `${operationsPath(scope)}/${entry.name}`)) {
      if (isPendingReceiptEntry(child.name)) continue;
      if (!(child.name === "result.json" && child.kind === "file" || child.name === "observations" && child.kind === "directory")) refuse("projection_journal_invalid", "A projection operation contains an unexpected evidence entry.");
    }
  }
}
function headForResult(authority: ReceiptAuthority, scope: ProjectionOperationScope, result: Stored<ProjectionOperationResult>): ProjectionJournalHead {
  // Revalidate the entire linked history before returning an older result.
  const state = readHistory(authority, scope);
  if (state.head === null) refuse("projection_journal_invalid", "Projection result has no complete history.");
  const contributors: Record<string, ProjectionJournalReference> = {};
  let current: Stored<ProjectionOperationResult> | null = result;
  const chain: Stored<ProjectionOperationResult>[] = [];
  while (current !== null) { chain.push(current); current = current.value.previous === null ? null : readResultReference(authority, scope, current.value.previous); }
  let nativeEvidence: ProjectionNativeEvidence = {};
  for (const entry of chain.toReversed()) {
    for (const key of Object.keys(entry.value.outcome === "receipt" ? entry.value.receipt.objects : {})) contributors[key] = entry.reference;
    const { intent } = readIntentReference(authority, entry.value.intent);
    nativeEvidence = extendNativeEvidence(nativeEvidence, entry.value.intent, intent, readObservations(authority, entry.value.intent));
  }
  return deepFreeze({ reference: result.reference, result: result.value, baseline: { objects: result.value.baseline }, contributors, nativeEvidence });
}
function extendNativeEvidence(previous: ProjectionNativeEvidence, reference: ProjectionIntentReference, intent: ProjectionOperationIntent, observations: readonly ProjectionJournalObservation[]): ProjectionNativeEvidence {
  const evidence: Record<string, readonly ProjectionNativeMembershipEvidence[]> = { ...previous };
  const selected = new Map(intent.projection.objects.map((object) => [object.key, object]));
  for (const observation of observations) {
    const event = observation.event;
    if (event.phase !== "membership-write-returned" && event.phase !== "membership-reused") continue;
    const object = selected.get(event.issueKey);
    if (object === undefined || object.adopt === undefined) refuse("projection_journal_observation_mismatch", "Native membership evidence has no selected adopted issue.");
    evidence[event.issueKey] = [...(evidence[event.issueKey] ?? []), { intent: reference, observation: observation.reference,
      source: intent.projection.source, adopt: object.adopt, projectId: intent.scope.projectId, event,
    }];
  }
  return deepFreeze(evidence);
}
function readObservations(authority: ReceiptAuthority, reference: ProjectionIntentReference): readonly ProjectionJournalObservation[] {
  const { intent } = readIntentReference(authority, reference);
  const namespace = `${operationsPath(intent.scope)}/${intent.key}/observations`;
  let entries;
  try { entries = listReceiptNamespaceEntries(authority, namespace); }
  catch (error) { if (isMissing(error)) return []; throw error; }
  // immutable-receipt's one content-addressed layout is namespace/sha256/digest.
  const addressDirectories = entries.filter((entry) => !isPendingReceiptEntry(entry.name));
  if (addressDirectories.some((entry) => entry.name !== "sha256" || entry.kind !== "directory")) refuse("projection_journal_invalid", "A projection observation namespace contains an unexpected entry.");
  const addressNamespace = `${namespace}/sha256`;
  const contents = addressDirectories.length === 0 ? [] : listReceiptNamespaceEntries(authority, addressNamespace);
  const observations = contents.filter((entry) => !isPendingReceiptEntry(entry.name)).map((entry) => {
    if (entry.kind !== "file" || !entry.name.endsWith(".json") || !sha256HexSchema.safeParse(entry.name.slice(0, -5)).success) refuse("projection_journal_invalid", "A projection observation address namespace contains an unexpected entry.");
    const stored = readRecord(authority, `${addressNamespace}/${entry.name}`);
    if (stored === null || stored.reference.sha256 !== entry.name.slice(0, -5)) refuse("projection_journal_reference_invalid", "A projection observation does not match its content address.");
    const record = parsed(observationSchema, stored.value);
    const event = parseProjectMembershipObservation(record.event);
    if (record.key !== intent.key || !equal(record.intent, reference)) refuse("projection_journal_reference_invalid", "A projection observation belongs to another intent.");
    validateObservation(intent, event);
    return deepFreeze({ ...record, reference: stored.reference, event });
  });
  const ordinals = observations.map((record) => `${record.invocationId}/${String(record.ordinal)}`);
  if (new Set(ordinals).size !== ordinals.length) refuse("projection_journal_ambiguous", "A projection invocation has two observations at one ordinal.");
  // Only ordinals within one invocation express order. UUID grouping is not a
  // clock or a claim that independent callers/external humans were serialized.
  return deepFreeze(observations.sort((left, right) => compareUtf8Bytes(left.invocationId, right.invocationId) || left.ordinal - right.ordinal));
}
function validateObservation(intent: ProjectionOperationIntent, event: ProjectMembershipObservation): void {
  const projectId = event.phase === "membership-read" ? event.requestedProjectId : event.projectId;
  const keys = new Map(intent.projection.objects.map((object) => [object.key, object.adopt]));
  if (projectId !== intent.scope.projectId || event.phase !== "membership-read" && !keys.has(event.issueKey)) refuse("projection_journal_observation_mismatch", "An observation describes another selected membership.");
  if (event.phase === "membership-read" || event.phase === "membership-write-requested") {
    const repository = event.repository;
    if (repository.id !== intent.scope.repositoryId || repository.nodeId !== intent.scope.repositoryNodeId || repository.organizationId !== intent.scope.organizationId) refuse("projection_journal_observation_mismatch", "An observation describes another native repository or organization.");
  }
  if (event.phase === "membership-write-requested" && (event.sourceFace.key !== event.issueKey || event.sourceFace.number !== keys.get(event.issueKey) || event.sourceFace.nodeId !== event.requestedIssueNodeId)) refuse("projection_journal_observation_mismatch", "A requested membership does not match its adopted native issue face.");
  if (event.phase === "membership-read" && (event.project !== null && (event.project.id !== intent.scope.projectId || event.project.organizationId !== intent.scope.organizationId) || event.sourceFaces.some((face) => keys.get(face.key) !== face.number))) refuse("projection_journal_observation_mismatch", "A read observation describes another Project or source face.");
}
