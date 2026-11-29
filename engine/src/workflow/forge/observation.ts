/**
 * The read-only observation contract and one-attempt coordinator.
 *
 * Repository readers own API parsing and pagination; the journal owns durable
 * selection, immutable receipts and payloads. This module owns their ordering,
 * per-surface success promotion and the meaning of freshness. No network,
 * filesystem, credentials, timer or retry loop lives here.
 */
import { z } from "zod";

import { relativePathViolationKinds } from "../../filesystem/path-boundary.ts";
import { canonicalDomainHash, canonicalJson, deepFreeze, sha256HexSchema, type CanonicalValue } from "../../kernel/integrity.ts";
import { parseJsonExact } from "../../kernel/json-integrity.ts";
import { cryptoDomain, schemaId } from "../../kernel/product-identity.ts";
import { bestEffort } from "../../shared/best-effort.ts";
import { forgeCodeMetadata, isForgeError, type ForgeClass, type ForgeCode } from "./codes.ts";

export const OBSERVATION_SURFACES = ["pullRequests", "issues", "mergeQueue", "pages", "defaultBranch"] as const;
export type ObservationSurface = typeof OBSERVATION_SURFACES[number];

const OBSERVATION_START_SCHEMA = schemaId("forge-observation-start", 1);
const OBSERVATION_COMPLETION_SCHEMA = schemaId("forge-observation-completion", 1);

/** Values are supplied by the one Forge configuration section, never defaulted here. */
export type ObservationSettings = Readonly<{ cadenceMs: number; staleAfterMs: number }>;

/** Non-secret provenance; a change in any field makes earlier data historical. */
export type ObservationScope = Readonly<{
  endpoint: string;
  repository: string;
  branch: string;
  principal: string;
  permissions: Readonly<Record<string, "read">>;
  configurationHash: string;
  sourceHash: string;
}>;

export type ObservationPayloadRef = Readonly<{ path: string; sha256: string }>;
export type ObservationCompleteness = Readonly<{
  pagination: "complete" | "not-applicable";
  /** Reading all pages is not a transaction across the repository. */
  snapshot: "not-atomic";
}>;

const STATUSES = ["complete", "partial", "unavailable", "deferred", "failed", "cancelled", "unknown"] as const;
export type ObservationSurfaceStatus = typeof STATUSES[number];

export type ObservationProblem = Readonly<{
  /** Canonical Forge code/class when known; raw messages are never retained. */
  code: ForgeCode | null;
  classification: ForgeClass | null;
  retryable: boolean | null;
  resetAt: string | null;
  retryAfterSeconds: number | null;
  reason: "forge" | "unexpected-error" | "clock-rollback" | "clock-unreadable" | "not-observed" | null;
}>;

export type ObservationReadResult =
  | Readonly<{ status: "complete"; payload: CanonicalValue; completeness: ObservationCompleteness }>
  | Readonly<{ status: Exclude<ObservationSurfaceStatus, "complete">; problem: ObservationProblem | null }>;

export type ObservationSurfaceResult = Readonly<{
  status: ObservationSurfaceStatus;
  startedAt: string | null;
  completedAt: string | null;
  payload: ObservationPayloadRef | null;
  completeness: ObservationCompleteness | null;
  problem: ObservationProblem | null;
}>;

export type ObservationSuccess = Readonly<{
  scopeHash: string;
  startedAt: string;
  completedAt: string;
  payload: ObservationPayloadRef;
  completeness: ObservationCompleteness;
}>;
export type ObservationLastGood = Readonly<Partial<Record<ObservationSurface, ObservationSuccess>>>;

export type ObservationStart = Readonly<{
  schemaVersion: typeof OBSERVATION_START_SCHEMA;
  scope: ObservationScope;
  scopeHash: string;
  startedAt: string | null;
}>;

export type ObservationCompletion = Readonly<{
  schemaVersion: typeof OBSERVATION_COMPLETION_SCHEMA;
  attemptId: string;
  scope: ObservationScope;
  scopeHash: string;
  startedAt: string | null;
  completedAt: string | null;
  clock: "forward" | "rollback" | "unreadable";
  surfaces: Readonly<Record<ObservationSurface, ObservationSurfaceResult>>;
  lastGood: ObservationLastGood;
}>;

/** The handle retains one nonwaiting journal lock for the entire async attempt. */
export type ObservationAttempt = Readonly<{
  attemptId: string;
  previousLastGood: ObservationLastGood;
  payload: (value: CanonicalValue) => ObservationPayloadRef;
  /** A durable completion is authoritative even if publishing its summary fails. */
  complete: (completion: ObservationCompletion) => void;
  close: () => void;
}>;
export type ObservationJournal = Readonly<{
  /** Returns only after the current selector and start are durable, before any read. */
  start: (start: ObservationStart) => ObservationAttempt;
}>;

const timestampSchema = z.string().refine((value) => {
  const milliseconds = Date.parse(value);
  return Number.isFinite(milliseconds) && new Date(milliseconds).toISOString() === value;
}, "expected a canonical ISO timestamp");
const settingsSchema = z.strictObject({ cadenceMs: z.number().int().positive().safe(), staleAfterMs: z.number().int().positive().safe() });
const scopeSchema = z.strictObject({
  endpoint: z.string().min(1), repository: z.string().min(1), branch: z.string().min(1), principal: z.string().min(1),
  permissions: z.record(z.string().min(1), z.literal("read")).refine((value) => Object.keys(value).length > 0, "explicit read permissions are required"),
  configurationHash: sha256HexSchema, sourceHash: sha256HexSchema,
});
const payloadRefSchema = z.strictObject({
  path: z.string().refine((value) => relativePathViolationKinds(value).length === 0, "expected a repository-relative evidence path"),
  sha256: sha256HexSchema,
});
const completenessSchema = z.strictObject({ pagination: z.enum(["complete", "not-applicable"]), snapshot: z.literal("not-atomic") });
const problemSchema = z.strictObject({
  code: z.string().min(1).nullable(), classification: z.string().min(1).nullable(), retryable: z.boolean().nullable(),
  resetAt: timestampSchema.nullable(), retryAfterSeconds: z.number().finite().nonnegative().nullable(),
  reason: z.enum(["forge", "unexpected-error", "clock-rollback", "clock-unreadable", "not-observed"]).nullable(),
}).superRefine((value, context) => {
  if (value.reason === "forge") {
    const metadata = forgeCodeMetadata(value.code);
    if (metadata === undefined || metadata.classification !== value.classification || metadata.retryable !== value.retryable) {
      context.addIssue({ code: "custom", message: "Forge problem metadata does not match its registered code" });
    }
  } else if (value.code !== null || value.classification !== null || value.retryable !== null || value.resetAt !== null || value.retryAfterSeconds !== null) {
    context.addIssue({ code: "custom", message: "a non-Forge problem cannot carry Forge metadata" });
  }
}).transform((value): ObservationProblem => {
  // Refinement refuses mismatches; the output tuple is always obtained from
  // the canonical owner, never an independent code/class/retry registry.
  const metadata = forgeCodeMetadata(value.code);
  return { ...value, code: metadata?.code ?? null, classification: metadata?.classification ?? null, retryable: metadata?.retryable ?? null };
});
const readResultSchema = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("complete"), payload: z.unknown().refine((value) => value !== undefined, "complete metadata is required"), completeness: completenessSchema }),
  z.strictObject({ status: z.enum(STATUSES.filter((status) => status !== "complete")), problem: problemSchema.nullable() }),
]);
const successSchema = z.strictObject({
  scopeHash: sha256HexSchema, startedAt: timestampSchema, completedAt: timestampSchema,
  payload: payloadRefSchema, completeness: completenessSchema,
}).refine((value) => Date.parse(value.completedAt) >= Date.parse(value.startedAt), "a success cannot run backwards");
const lastGoodSchema = z.partialRecord(z.enum(OBSERVATION_SURFACES), successSchema);
const surfaceResultSchema = z.strictObject({
  status: z.enum(STATUSES), startedAt: timestampSchema.nullable(), completedAt: timestampSchema.nullable(),
  payload: payloadRefSchema.nullable(), completeness: completenessSchema.nullable(), problem: problemSchema.nullable(),
}).superRefine((value, context) => {
  if (value.status === "complete") {
    if (value.payload === null || value.completeness === null || value.problem !== null || value.startedAt === null || value.completedAt === null || Date.parse(value.completedAt) < Date.parse(value.startedAt)) {
      context.addIssue({ code: "custom", message: "a complete surface needs a forward interval and complete payload, without a problem" });
    }
  } else if (value.payload !== null || value.completeness !== null) {
    context.addIssue({ code: "custom", message: "an incomplete surface cannot publish a complete payload" });
  }
});
const startSchema = z.strictObject({
  schemaVersion: z.literal(OBSERVATION_START_SCHEMA), scope: scopeSchema, scopeHash: sha256HexSchema, startedAt: timestampSchema.nullable(),
}).refine((value) => value.scopeHash === observationScopeHash(value.scope), "scope hash does not match the selected scope");
const completionSchema = z.strictObject({
  schemaVersion: z.literal(OBSERVATION_COMPLETION_SCHEMA), attemptId: z.string().min(1), scope: scopeSchema, scopeHash: sha256HexSchema,
  startedAt: timestampSchema.nullable(), completedAt: timestampSchema.nullable(), clock: z.enum(["forward", "rollback", "unreadable"]),
  surfaces: z.record(z.enum(OBSERVATION_SURFACES), surfaceResultSchema), lastGood: lastGoodSchema,
}).superRefine((value, context) => {
  if (value.scopeHash !== observationScopeHash(value.scope)) context.addIssue({ code: "custom", message: "scope hash does not match the selected scope" });
  if (value.clock === "forward" && (value.startedAt === null || value.completedAt === null || Date.parse(value.completedAt) < Date.parse(value.startedAt))) {
    context.addIssue({ code: "custom", message: "a forward attempt needs a forward interval" });
  }
  for (const surface of OBSERVATION_SURFACES) {
    const result = value.surfaces[surface];
    if (result.status !== "complete") continue;
    if (value.clock !== "forward") context.addIssue({ code: "custom", message: "an unstable attempt cannot promote a surface" });
    if (value.startedAt !== null && value.completedAt !== null && result.startedAt !== null && result.completedAt !== null && (Date.parse(result.startedAt) < Date.parse(value.startedAt) || Date.parse(result.completedAt) > Date.parse(value.completedAt))) {
      context.addIssue({ code: "custom", message: `complete ${surface} lies outside its attempt interval` });
    }
    const success = value.lastGood[surface];
    if (success === undefined || success.scopeHash !== value.scopeHash || success.startedAt !== result.startedAt || success.completedAt !== result.completedAt || canonicalJson(success.payload) !== canonicalJson(result.payload) || canonicalJson(success.completeness) !== canonicalJson(result.completeness)) {
      context.addIssue({ code: "custom", message: `complete ${surface} is not the corresponding last success` });
    }
  }
});

function parseObservationSettings(value: unknown): ObservationSettings { return deepFreeze(settingsSchema.parse(value)); }
export function parseObservationScope(value: unknown): ObservationScope { return deepFreeze(scopeSchema.parse(value)); }
export function parseObservationLastGood(value: unknown): ObservationLastGood { return deepFreeze(lastGoodSchema.parse(value)); }
export function parseObservationStart(value: unknown): ObservationStart { return deepFreeze(startSchema.parse(value)); }
export function parseObservationCompletion(value: unknown): ObservationCompletion { return deepFreeze(completionSchema.parse(value)); }

export function observationScopeHash(scope: ObservationScope): string {
  return canonicalDomainHash(cryptoDomain("forge-observation-scope", 1), scope);
}

function timestamp(now: () => Date): string | null {
  try { const value = now(); return Number.isFinite(value.getTime()) ? value.toISOString() : null; } catch { return null; }
}

function problem(reason: Exclude<ObservationProblem["reason"], "forge" | null>, error?: unknown): ObservationProblem {
  const metadata = isForgeError(error) ? forgeCodeMetadata(error.forgeCode) : undefined;
  if (metadata === undefined || !isForgeError(error)) return deepFreeze({ code: null, classification: null, retryable: null, resetAt: null, retryAfterSeconds: null, reason });
  const facts = bestEffort(() => ({ reset: error.facts["resetAt"], retry: error.facts["retryAfterSeconds"] }));
  const reset = facts?.reset;
  const retry = facts?.retry;
  const resetAt = typeof reset === "string" && timestampSchema.safeParse(reset).success ? reset : null;
  return deepFreeze({
    ...metadata, resetAt,
    retryAfterSeconds: typeof retry === "number" && Number.isFinite(retry) && retry >= 0 ? retry : null, reason: "forge",
  });
}

function incomplete(status: Exclude<ObservationSurfaceStatus, "complete">, startedAt: string | null, completedAt: string | null, issue: ObservationProblem | null): ObservationSurfaceResult {
  return deepFreeze({ status, startedAt, completedAt, payload: null, completeness: null, problem: issue });
}

function parseReadResult(value: unknown): ObservationReadResult {
  // Canonical JSON supplies a stable value snapshot, not a privacy guarantee.
  // The native reader still owns safe DTO projection and the journal owns the
  // final approved-payload privacy boundary. Callers must not supply raw responses.
  const parsed = readResultSchema.parse(parseJsonExact(canonicalJson(value))?.value);
  if (parsed.status !== "complete") return deepFreeze(parsed);
  // The value has passed the canonical JSON encoder and exact JSON parser.
  return deepFreeze({ ...parsed, payload: parsed.payload as CanonicalValue });
}

export type ObserveOnceOptions = Readonly<{
  scope: ObservationScope;
  /** Legacy callers may validate their freshness/unit policy; a one-shot itself has no cadence. */
  settings?: ObservationSettings;
  readers: Readonly<Partial<Record<ObservationSurface, (signal?: AbortSignal) => Promise<ObservationReadResult>>>>;
  journal: ObservationJournal;
  now: () => Date;
  signal?: AbortSignal;
}>;

/** One attempt; persistence failures propagate and are never converted into a pass. */
export async function observeOnce(options: ObserveOnceOptions): Promise<ObservationCompletion> {
  const scope = parseObservationScope(options.scope);
  const settings = options.settings;
  if (settings !== undefined) parseObservationSettings(settings);
  // Select every port before the first await. Replacing the caller's input
  // object cannot change an admitted attempt's readers, clock or signal.
  const now = options.now;
  const signal = options.signal;
  const cancelled = (): boolean => signal?.aborted === true;
  const configuredReaders = options.readers;
  const readers: Partial<Record<ObservationSurface, (signal?: AbortSignal) => Promise<ObservationReadResult>>> = {};
  for (const surface of OBSERVATION_SURFACES) {
    const reader = configuredReaders[surface];
    if (reader !== undefined) readers[surface] = reader;
  }
  Object.freeze(readers);
  const scopeHash = observationScopeHash(scope);
  const startedAt = timestamp(now);
  const attempt = options.journal.start(parseObservationStart({ schemaVersion: OBSERVATION_START_SCHEMA, scope, scopeHash, startedAt }));
  try {
    const previousLastGood = parseObservationLastGood(attempt.previousLastGood);
    let lastGood: Partial<Record<ObservationSurface, ObservationSuccess>> = { ...previousLastGood };
    const surfaces = {} as Record<ObservationSurface, ObservationSurfaceResult>;
    let clock: ObservationCompletion["clock"] = startedAt === null ? "unreadable" : "forward";
    let latestTime = startedAt;
    const checkClock = (value: string | null): void => {
      if (value === null) clock = "unreadable";
      else if (latestTime !== null && Date.parse(value) < Date.parse(latestTime) && clock !== "unreadable") clock = "rollback";
      if (value !== null) latestTime = value;
    };
    const currentClock = (): ObservationCompletion["clock"] => clock;
    for (const surface of OBSERVATION_SURFACES) {
      const readStartedAt = timestamp(now);
      checkClock(readStartedAt);
      if (cancelled()) { surfaces[surface] = incomplete("cancelled", readStartedAt, readStartedAt, null); continue; }
      const beforeClock = currentClock();
      if (beforeClock !== "forward") { surfaces[surface] = incomplete("unknown", readStartedAt, readStartedAt, problem(beforeClock === "rollback" ? "clock-rollback" : "clock-unreadable")); continue; }
      const reader = readers[surface];
      if (reader === undefined) { surfaces[surface] = incomplete("unknown", readStartedAt, readStartedAt, problem("not-observed")); continue; }
      let answer: ObservationReadResult;
      try { answer = parseReadResult(await reader(signal)); } catch (error) {
        const endedAt = timestamp(now); checkClock(endedAt);
        const issue = cancelled() ? null : problem("unexpected-error", error);
        const wasCancelled = cancelled();
        const status = wasCancelled ? "cancelled" : issue?.classification === "refused" ? "unavailable" : issue?.classification === "budget" ? "deferred" : "failed";
        surfaces[surface] = incomplete(status, readStartedAt, endedAt, wasCancelled ? null : issue);
        continue;
      }
      const endedAt = timestamp(now);
      checkClock(endedAt);
      if (cancelled()) { surfaces[surface] = incomplete("cancelled", readStartedAt, endedAt, null); continue; }
      const afterClock = currentClock();
      if (afterClock !== "forward" || readStartedAt === null || endedAt === null) { surfaces[surface] = incomplete("unknown", readStartedAt, endedAt, problem(afterClock === "rollback" ? "clock-rollback" : "clock-unreadable")); continue; }
      if (answer.status !== "complete") {
        const parsed = surfaceResultSchema.parse(incomplete(answer.status, readStartedAt, endedAt, answer.problem));
        surfaces[surface] = deepFreeze(parsed);
        continue;
      }
      const completeness = deepFreeze(completenessSchema.parse(answer.completeness));
      const payload = deepFreeze(payloadRefSchema.parse(attempt.payload(answer.payload)));
      surfaces[surface] = deepFreeze({ status: "complete", startedAt: readStartedAt, completedAt: endedAt, payload, completeness, problem: null });
      lastGood[surface] = deepFreeze({ scopeHash, startedAt: readStartedAt, completedAt: endedAt, payload, completeness });
    }
    const completedAt = timestamp(now);
    checkClock(completedAt);
    const finalClock = currentClock();
    if (finalClock !== "forward") {
      lastGood = { ...previousLastGood };
      for (const surface of OBSERVATION_SURFACES) {
        const result = surfaces[surface];
        if (result.status === "complete") surfaces[surface] = incomplete("unknown", result.startedAt, result.completedAt, problem(finalClock === "rollback" ? "clock-rollback" : "clock-unreadable"));
      }
    }
    const completion = parseObservationCompletion({ schemaVersion: OBSERVATION_COMPLETION_SCHEMA, attemptId: attempt.attemptId, scope, scopeHash, startedAt, completedAt, clock: finalClock, surfaces, lastGood });
    attempt.complete(completion);
    return completion;
  } finally {
    attempt.close();
  }
}

export type ObservationFreshness = Readonly<{
  state: "fresh" | "stale" | "historical" | "unknown";
  ageMs: number | null;
  reason: "scope-changed" | "never-succeeded" | "clock-unreadable" | "clock-rollback" | null;
}>;

/** Latest attempt and latest success are separate facts, including on failure. */
export function observationFreshness(
  success: ObservationSuccess | undefined,
  currentScopeHash: string,
  settings: ObservationSettings,
  now: Date,
  latestInterval?: Pick<ObservationCompletion, "startedAt" | "completedAt" | "clock">,
): ObservationFreshness {
  const configured = parseObservationSettings(settings);
  if (success === undefined) return deepFreeze({ state: "unknown", ageMs: null, reason: "never-succeeded" });
  if (success.scopeHash !== currentScopeHash) return deepFreeze({ state: "historical", ageMs: null, reason: "scope-changed" });
  const nowMs = now.getTime();
  if (!Number.isFinite(nowMs) || latestInterval?.clock === "unreadable") return deepFreeze({ state: "unknown", ageMs: null, reason: "clock-unreadable" });
  const last = Date.parse(success.completedAt);
  const intervalTimes = latestInterval === undefined ? [] : [latestInterval.startedAt, latestInterval.completedAt].filter((value): value is string => value !== null).map(Date.parse);
  if (!Number.isFinite(last) || intervalTimes.some((value) => !Number.isFinite(value))) return deepFreeze({ state: "unknown", ageMs: null, reason: "clock-unreadable" });
  if (latestInterval?.clock === "rollback" || nowMs < last || intervalTimes.some((value) => nowMs < value)) return deepFreeze({ state: "unknown", ageMs: null, reason: "clock-rollback" });
  const ageMs = nowMs - last;
  return deepFreeze({ state: ageMs <= configured.staleAfterMs ? "fresh" : "stale", ageMs, reason: null });
}

export function observationPassed(completion: ObservationCompletion): boolean {
  return completion.clock === "forward" && OBSERVATION_SURFACES.every((surface) => completion.surfaces[surface].status === "complete");
}
