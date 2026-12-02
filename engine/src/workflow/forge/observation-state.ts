/**
 * Durable observation adapter, scoped by the existing repository registry.
 *
 * The selected attempt is published before a reader may make an outbound call.
 * Immutable completion is authoritative; the mutable summary is only a cache.
 * Inspection takes no lock and creates nothing. A previous success remains
 * historical success when the newest selected attempt has no completion.
 */
import { join, relative, sep } from "node:path";

import { z } from "zod";

import { atomicWriteFile } from "../../filesystem/atomic-write.ts";
import { readDurableFile, withDurableDirectory } from "../../filesystem/durable-filesystem.ts";
import { tryAcquireFileLock } from "../../filesystem/file-lock.ts";
import {
  allocateReceiptAttempt,
  ensureReceiptAuthority,
  inspectReceiptAuthority,
  readContentAddressed,
  readImmutableEvidence,
  writeImmutableEvidence,
  type ReceiptAuthority,
} from "../../filesystem/immutable-receipt.ts";
import { relativePathViolationKinds } from "../../filesystem/path-boundary.ts";
import { PRIVATE_STATE_FILE_MODE } from "../../filesystem/private-state.ts";
import { HarnessError } from "../../kernel/errors.ts";
import { canonicalJson, deepFreeze, randomUuid, sha256, sha256HexSchema, type CanonicalValue } from "../../kernel/integrity.ts";
import { assertNoDuplicateJsonObjectKeys, parseJsonExact } from "../../kernel/json-integrity.ts";
import { schemaId } from "../../kernel/product-identity.ts";
import { persistableText } from "../../privacy/evidence-handler.ts";
import { bestEffort } from "../../shared/best-effort.ts";
import { repositoryRegistryArea, type RepositoryRegistry } from "../repository-registry.ts";
import {
  parseObservationCompletion,
  parseObservationLastGood,
  parseObservationStart,
  type ObservationAttempt,
  type ObservationCompletion,
  type ObservationJournal,
  type ObservationLastGood,
  type ObservationPayloadRef,
  type ObservationStart,
} from "./observation.ts";

const STATE_NAMESPACE = "forge-observations";
const PAYLOAD_NAMESPACE = "payloads";
const JSON_EXTENSION = ".json";
const CURRENT_SCHEMA = schemaId("forge-observation-current", 1);
const SUMMARY_SCHEMA = schemaId("forge-observation-summary", 1);
const UNKNOWN_SCHEMA = schemaId("forge-observation-outcome-unknown", 1);

/** Protocol names, shared with narrow filesystem-failure controls. */
export const OBSERVATION_STATE_FILES = deepFreeze({
  current: "current.json",
  summary: "summary.json",
  lock: "observer.lock",
  start: "start.json",
  completion: "completion.json",
  outcomeUnknown: "outcome-unknown.json",
} as const);

const relativePathSchema = z.string().refine((value) => relativePathViolationKinds(value).length === 0);
const currentSchema = z.strictObject({
  schemaVersion: z.literal(CURRENT_SCHEMA),
  attemptId: z.string().uuid(),
  start: z.unknown(),
  previousLastGood: z.unknown(),
  startPath: relativePathSchema,
  completionPath: relativePathSchema,
  outcomeUnknownPath: relativePathSchema,
});
const summarySchema = z.strictObject({
  schemaVersion: z.literal(SUMMARY_SCHEMA),
  attemptId: z.string().uuid(),
  completion: z.strictObject({ path: relativePathSchema, sha256: sha256HexSchema }),
});

type Current = Readonly<Omit<z.infer<typeof currentSchema>, "start" | "previousLastGood"> & {
  start: ObservationStart;
  previousLastGood: ObservationLastGood;
}>;

export type ObservationStoredState = Readonly<{
  attemptId: string;
  start: ObservationStart;
  previousLastGood: ObservationLastGood;
  /** False means selection was durable but publishing the start did not finish. */
  startPublished: boolean;
  completion: ObservationCompletion | null;
  summaryStale: boolean;
}>;

export type ObservationJournalOptions = Readonly<{
  registry: RepositoryRegistry;
  /** Narrow existing-owner seams; production callers use the default owners. */
  atomicWriter?: typeof atomicWriteFile;
  immutableWriter?: typeof writeImmutableEvidence;
}>;

function refusal(code: string): HarnessError {
  return new HarnessError("Observation state could not be admitted", code);
}

function hasCode(error: unknown, code: string): boolean {
  return error instanceof HarnessError && error.code === code;
}

function relativeRoot(registry: RepositoryRegistry, scopeHash: string): string {
  if (!sha256HexSchema.safeParse(scopeHash).success) throw refusal("observation_scope_hash_invalid");
  const root = relative(registry.commonDir, join(repositoryRegistryArea(registry, "timeline"), STATE_NAMESPACE, scopeHash)).split(sep).join("/");
  if (relativePathViolationKinds(root).length !== 0) throw refusal("observation_state_root_invalid");
  return root;
}

/** Pure path derivation; no existence check, creation, credentials or network. */
export function observationStatePaths(registry: RepositoryRegistry, scopeHash: string): Readonly<{
  root: string; current: string; summary: string; lock: string;
}> {
  const root = join(registry.commonDir, ...relativeRoot(registry, scopeHash).split("/"));
  return deepFreeze({
    root,
    current: join(root, OBSERVATION_STATE_FILES.current),
    summary: join(root, OBSERVATION_STATE_FILES.summary),
    lock: join(root, OBSERVATION_STATE_FILES.lock),
  });
}

/** The immutable receipt owner requires one canonical JSON line, including LF. */
function receiptBytes(canonicalText: string): Buffer {
  return Buffer.from(`${canonicalText}\n`, "utf8");
}

function json(bytes: Uint8Array): unknown {
  const text = Buffer.from(bytes).toString("utf8");
  assertNoDuplicateJsonObjectKeys(text, "Observation state JSON has duplicate keys", "observation_state_json_invalid");
  const parsed = parseJsonExact(text);
  if (parsed === undefined || !receiptBytes(canonicalJson(parsed.value)).equals(Buffer.from(bytes))) throw refusal("observation_state_json_invalid");
  return parsed.value;
}

/** Integrity-bearing metadata is refused if privacy projection changes it. */
function metadataBytes(value: unknown): Buffer {
  const text = canonicalJson(value);
  if (persistableText(text) !== text) throw refusal("observation_metadata_privacy_refused");
  return receiptBytes(text);
}

function scopedLastGood(value: unknown, scopeHash: string): ObservationLastGood {
  const lastGood = parseObservationLastGood(value);
  if (Object.values(lastGood).some((success) => success.scopeHash !== scopeHash)) throw refusal("observation_last_good_scope_mismatch");
  return lastGood;
}

function parseCurrent(value: unknown, scopeHash: string): Current {
  try {
    const current = currentSchema.parse(value);
    // allocateReceiptAttempt owns this directory layout. A persisted selector
    // must name that exact attempt's roles, not arbitrary valid relative paths.
    const expected = attemptPaths(`attempts/${current.attemptId}`);
    if (current.startPath !== expected.startPath || current.completionPath !== expected.completionPath || current.outcomeUnknownPath !== expected.outcomeUnknownPath) {
      throw refusal("observation_current_pointer_mismatch");
    }
    const start = parseObservationStart(current.start);
    if (start.scopeHash !== scopeHash) throw refusal("observation_current_scope_mismatch");
    return deepFreeze({ ...current, start, previousLastGood: scopedLastGood(current.previousLastGood, scopeHash) });
  } catch (error) {
    if (error instanceof HarnessError) throw error;
    throw refusal("observation_current_invalid");
  }
}

function attemptPaths(relativeDirectory: string): Readonly<{
  startPath: string; completionPath: string; outcomeUnknownPath: string;
}> {
  return {
    startPath: `${relativeDirectory}/${OBSERVATION_STATE_FILES.start}`,
    completionPath: `${relativeDirectory}/${OBSERVATION_STATE_FILES.completion}`,
    outcomeUnknownPath: `${relativeDirectory}/${OBSERVATION_STATE_FILES.outcomeUnknown}`,
  };
}

function readMutable(authority: ReceiptAuthority, name: string): Buffer | null {
  return withDurableDirectory({
    absoluteRoot: authority.repositoryRoot,
    relativeSegments: authority.relativeRoot.split("/"),
    create: false,
  }, (directory) => {
    const result = readDurableFile(directory, name);
    if (result.disposition === "missing") return null;
    if (result.disposition === "unsafe") throw refusal("observation_state_file_unsafe");
    return result.bytes;
  });
}

function readOptionalReceipt(authority: ReceiptAuthority, path: string): Buffer | null {
  try { return readImmutableEvidence(authority, path, "canonical-json"); } catch (error) {
    if (hasCode(error, "receipt_file_missing") || hasCode(error, "receipt_parent_missing")) return null;
    throw error;
  }
}

function bindCompletion(value: unknown, current: Current): ObservationCompletion {
  let completion: ObservationCompletion;
  try {
    completion = parseObservationCompletion(value);
    scopedLastGood(completion.lastGood, current.start.scopeHash);
  } catch (error) {
    if (error instanceof HarnessError) throw error;
    throw refusal("observation_completion_invalid");
  }
  if (completion.attemptId !== current.attemptId || completion.scopeHash !== current.start.scopeHash ||
    completion.startedAt !== current.start.startedAt || canonicalJson(completion.scope) !== canonicalJson(current.start.scope)) {
    throw refusal("observation_completion_attempt_mismatch");
  }
  return completion;
}

function readState(authority: ReceiptAuthority, scopeHash: string): Readonly<{ current: Current; state: ObservationStoredState }> | null {
  const selectedBytes = readMutable(authority, OBSERVATION_STATE_FILES.current);
  if (selectedBytes === null) return null;
  const current = parseCurrent(json(selectedBytes), scopeHash);
  const startBytes = readOptionalReceipt(authority, current.startPath);
  if (startBytes !== null && !startBytes.equals(receiptBytes(canonicalJson(current.start)))) throw refusal("observation_start_mismatch");
  const completionBytes = readOptionalReceipt(authority, current.completionPath);
  if (completionBytes !== null && startBytes === null) throw refusal("observation_completion_without_start");
  const completion = completionBytes === null ? null : bindCompletion(json(completionBytes), current);
  // A typed success reference is useful only while its safe addressed payload
  // still exists and agrees with the named immutable bytes in this scope.
  for (const lastGood of [current.previousLastGood, completion?.lastGood ?? {}]) {
    for (const success of Object.values(lastGood)) readPayload(authority, success.payload);
  }
  let summaryStale = true;
  if (completionBytes !== null) {
    // Missing, unsafe, unreadable or corrupt derived bytes never replace or
    // conceal a valid selected receipt. Authoritative reads stay outside this
    // narrow catch and continue to refuse unsafe state.
    summaryStale = bestEffort(() => {
      const summaryBytes = readMutable(authority, OBSERVATION_STATE_FILES.summary);
      if (summaryBytes === null) return true;
      const summary = summarySchema.parse(json(summaryBytes));
      return summary.attemptId !== current.attemptId || summary.completion.path !== current.completionPath || summary.completion.sha256 !== sha256(completionBytes);
    }) ?? true;
  }
  const reselectedBytes = readMutable(authority, OBSERVATION_STATE_FILES.current);
  if (reselectedBytes === null || !selectedBytes.equals(reselectedBytes)) throw refusal("observation_selection_changed");
  return deepFreeze({
    current,
    state: { attemptId: current.attemptId, start: current.start, previousLastGood: current.previousLastGood, startPublished: startBytes !== null, completion, summaryStale },
  });
}

/** Reads only the selected attempt. An old summary is never a latest-attempt fallback. */
export function inspectObservationState(registry: RepositoryRegistry, scopeHash: string): ObservationStoredState | null {
  let authority: ReceiptAuthority;
  try { authority = inspectReceiptAuthority(registry.commonDir, relativeRoot(registry, scopeHash)); } catch (error) {
    if (hasCode(error, "receipt_parent_missing")) return null;
    throw error;
  }
  return readState(authority, scopeHash)?.state ?? null;
}

function readPayload(authority: ReceiptAuthority, reference: ObservationPayloadRef): Buffer {
  const addressed = readContentAddressed(authority, { namespace: PAYLOAD_NAMESPACE, extension: JSON_EXTENSION, sha256: reference.sha256 });
  if (addressed === undefined) throw refusal("observation_payload_missing");
  const named = readImmutableEvidence(authority, reference.path, "canonical-json");
  if (!named.equals(addressed)) throw refusal("observation_payload_reference_mismatch");
  return addressed;
}

/** The existing content-addressed reader verifies the safe payload's actual bytes. */
export function readObservationPayload(registry: RepositoryRegistry, scopeHash: string, reference: ObservationPayloadRef): CanonicalValue {
  const authority = inspectReceiptAuthority(registry.commonDir, relativeRoot(registry, scopeHash));
  return json(readPayload(authority, reference)) as CanonicalValue;
}

export function createObservationJournal(options: ObservationJournalOptions): ObservationJournal {
  const atomicWriter = options.atomicWriter ?? atomicWriteFile;
  const immutableWriter = options.immutableWriter ?? writeImmutableEvidence;
  const writeMutable = (path: string, value: unknown): void => {
    const result = atomicWriter(path, metadataBytes(value), { requiredMode: PRIVATE_STATE_FILE_MODE, durable: true, createParentDirectories: false });
    if (!result.success) {
      if (result.error !== undefined) throw result.error;
      throw refusal("observation_state_write_failed");
    }
  };
  return Object.freeze({
    start(input: ObservationStart): ObservationAttempt {
      let start: ObservationStart;
      try { start = parseObservationStart(input); } catch { throw refusal("observation_start_invalid"); }
      // Check privacy before even publishing a selection; redaction must not
      // silently change scope identity. Payloads instead hash safe bytes below.
      metadataBytes(start);
      const paths = observationStatePaths(options.registry, start.scopeHash);
      const authority = ensureReceiptAuthority(options.registry.commonDir, relativeRoot(options.registry, start.scopeHash));
      const lock = tryAcquireFileLock(paths.lock, { holder: "read-only Forge observation" });
      if (lock.state !== "taken") throw refusal("observation_attempt_busy");
      try {
        const previous = readState(authority, start.scopeHash);
        const previousLastGood = previous?.state.completion?.lastGood ?? previous?.state.previousLastGood ?? {};
        if (previous !== null && previous.state.completion === null) {
          // This is knowledge of a missing completion, not an invented native
          // cancellation outcome. Preserve it before advancing the selector.
          const unknown = metadataBytes({ schemaVersion: UNKNOWN_SCHEMA, outcome: "unknown", attemptId: previous.current.attemptId, start: previous.current.start, startPublished: previous.state.startPublished, previousLastGood });
          const existing = readOptionalReceipt(authority, previous.current.outcomeUnknownPath);
          if (existing === null) immutableWriter(authority, { mode: "exclusive-path", path: previous.current.outcomeUnknownPath, contentKind: "canonical-json", bytes: unknown });
          else if (!existing.equals(unknown)) throw refusal("observation_unknown_outcome_mismatch");
        }
        // The receipt allocator requires a raw UUID for its directory nonce.
        const attempt = allocateReceiptAttempt(authority, randomUuid());
        const current: Current = deepFreeze({
          schemaVersion: CURRENT_SCHEMA,
          attemptId: attempt.attemptId,
          start,
          previousLastGood: scopedLastGood(previousLastGood, start.scopeHash),
          ...attemptPaths(attempt.relativeDirectory),
        });
        writeMutable(paths.current, current);
        immutableWriter(authority, { mode: "exclusive-path", path: current.startPath, contentKind: "canonical-json", bytes: metadataBytes(start) });
        let closed = false;
        let completionAttempted = false;
        const assertOpen = (): void => { if (closed || completionAttempted) throw refusal("observation_attempt_closed"); };
        return Object.freeze({
          attemptId: current.attemptId,
          previousLastGood: current.previousLastGood,
          payload(value: CanonicalValue): ObservationPayloadRef {
            assertOpen();
            // The domain/HTTP adapter supplies only approved typed fields.
            // Defense in depth: planted raw fake fields/secrets are redacted
            // by the canonical privacy owner; only those safe bytes are hashed.
            const safe = parseJsonExact(persistableText(canonicalJson(value)));
            if (safe === undefined) throw refusal("observation_payload_privacy_refused");
            const written = immutableWriter(authority, { mode: "content-addressed", namespace: PAYLOAD_NAMESPACE, extension: JSON_EXTENSION, contentKind: "canonical-json", bytes: receiptBytes(canonicalJson(safe.value)) });
            return deepFreeze({ path: written.path, sha256: written.sha256 });
          },
          complete(inputCompletion: ObservationCompletion): void {
            assertOpen();
            completionAttempted = true;
            const completion = bindCompletion(inputCompletion, current);
            for (const success of Object.values(completion.lastGood)) readPayload(authority, success.payload);
            const written = immutableWriter(authority, { mode: "exclusive-path", path: current.completionPath, contentKind: "canonical-json", bytes: metadataBytes(completion) });
            writeMutable(paths.summary, { schemaVersion: SUMMARY_SCHEMA, attemptId: current.attemptId, completion: { path: written.path, sha256: written.sha256 } });
          },
          close(): void {
            if (closed) return;
            closed = true;
            lock.handle.release();
          },
        });
      } catch (error) {
        lock.handle.release();
        throw error;
      }
    },
  });
}
