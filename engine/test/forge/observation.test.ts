import assert from "node:assert/strict";
import { chmodSync, existsSync, lstatSync, readFileSync, readdirSync, symlinkSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { atomicWriteFile } from "../../src/filesystem/atomic-write.ts";
import { writeImmutableEvidence } from "../../src/filesystem/immutable-receipt.ts";
import { pinnedPathIdentity } from "../../src/filesystem/pinned-path-internal.ts";
import { PRIVATE_STATE_FILE_MODE } from "../../src/filesystem/private-state.ts";
import { HarnessError } from "../../src/kernel/errors.ts";
import { canonicalJson, sha256 } from "../../src/kernel/integrity.ts";
import { parseJsonExact } from "../../src/kernel/json-integrity.ts";
import { configuredRuntimeAdmission, withAdmittedNodeRuntime } from "../../src/runtime/admitted-node-runtime.ts";
import { ForgeError, forgeCodeMetadata } from "../../src/workflow/forge/codes.ts";
import {
  OBSERVATION_SURFACES,
  observationFreshness,
  observationPassed,
  observationScopeHash,
  observeOnce,
  parseObservationCompletion,
  type ObservationProblem,
  type ObservationScope,
} from "../../src/workflow/forge/observation.ts";
import { observationUnitDrift, renderObservationUnits, type ObservationUnitBinding } from "../../src/workflow/forge/observation-units.ts";
import {
  OBSERVATION_STATE_FILES,
  createObservationJournal,
  inspectObservationState,
  observationStatePaths,
  readObservationPayload,
} from "../../src/workflow/forge/observation-state.ts";
import { repositoryRegistry } from "../../src/workflow/repository-registry.ts";
import { createTempDir } from "../support/temp-dir.ts";

type ObserveOptions = Parameters<typeof observeOnce>[0];
type Journal = ObserveOptions["journal"];
type Completion = Awaited<ReturnType<typeof observeOnce>>;
type Surface = typeof OBSERVATION_SURFACES[number];
type Reader = NonNullable<ObserveOptions["readers"][Surface]>;

const SETTINGS = Object.freeze({ cadenceMs: 300_000, staleAfterMs: 600_000 });
const SCOPE: ObservationScope = Object.freeze({
  endpoint: "https://api.github.com",
  repository: "fixture/observer",
  branch: "main",
  principal: "fixture:read-only",
  permissions: Object.freeze({ contents: "read", pull_requests: "read", metadata: "read" }),
  configurationHash: sha256("observation fixture configuration"),
  sourceHash: sha256("observation fixture source"),
});

function clockFixture(): { now: () => Date; advance: (milliseconds: number) => void } {
  let current = Date.UTC(2026, 10, 15);
  return {
    now: () => new Date(current),
    advance: (milliseconds) => { current += milliseconds; },
  };
}

function journalFixture(options: Readonly<{
  previousLastGood?: Completion["lastGood"];
  failStart?: boolean;
  failPayload?: boolean;
  failComplete?: boolean;
}> = {}): Readonly<{
  journal: Journal;
  trace: string[];
  completions: Completion[];
  payloads: ReadonlyMap<string, string>;
  lastGood: () => Completion["lastGood"];
}> {
  const trace: string[] = [];
  const completions: Completion[] = [];
  const payloads = new Map<string, string>();
  let lastGood = options.previousLastGood ?? {};
  let attempt = 0;
  const journal: Journal = {
    start() {
      trace.push("start");
      if (options.failStart === true) throw new Error("synthetic start publication failure");
      attempt += 1;
      return {
        attemptId: `00000000-0000-4000-8000-${String(attempt).padStart(12, "0")}`,
        previousLastGood: lastGood,
        payload(value) {
          trace.push("payload");
          if (options.failPayload === true) throw new Error("synthetic payload publication failure");
          const text = canonicalJson(value);
          const digest = sha256(text);
          const path = `payloads/${digest}.json`;
          payloads.set(path, text);
          return { path, sha256: digest };
        },
        complete(completion) {
          trace.push("complete");
          if (options.failComplete === true) throw new Error("synthetic completion publication failure");
          completions.push(completion);
          lastGood = completion.lastGood;
        },
        close() { trace.push("close"); },
      };
    },
  };
  return { journal, trace, completions, payloads, lastGood: () => lastGood };
}

function readerFixture(
  trace: string[],
  clock: ReturnType<typeof clockFixture>,
  overrides: Partial<Record<Surface, Reader>> = {},
): ObserveOptions["readers"] {
  return Object.fromEntries(OBSERVATION_SURFACES.map((surface) => [surface, async (signal?: AbortSignal) => {
    trace.push(`read:${surface}`);
    clock.advance(1);
    const override = overrides[surface];
    if (override !== undefined) return await override(signal);
    return {
      status: "complete",
      payload: { surface, revision: 1 },
      completeness: { pagination: "complete", snapshot: "not-atomic" },
    };
  }])) as ObserveOptions["readers"];
}

function heldReaderFixture(): Readonly<{ reader: Reader; entered: Promise<void>; release: () => void }> {
  let enter = (): void => { assert.fail("the held reader entry was not initialized"); };
  let release = (): void => { assert.fail("the held reader release was not initialized"); };
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const pending = new Promise<void>((resolve) => { release = resolve; });
  return {
    entered,
    release,
    reader: async () => {
      enter();
      await pending;
      return { status: "complete", payload: { surface: "pullRequests", revision: 1 }, completeness: { pagination: "complete", snapshot: "not-atomic" } };
    },
  };
}

function fixtureJsonRecord(bytes: string): Record<string, unknown> {
  const parsed = parseJsonExact(bytes);
  assert.ok(parsed !== undefined && parsed.value !== null && typeof parsed.value === "object" && !Array.isArray(parsed.value));
  return parsed.value as Record<string, unknown>;
}

function errorCode(code: string): (error: unknown) => boolean {
  return (error) => error instanceof HarnessError && error.code === code;
}

test("observation durably starts before reading and completes every configured surface once", async () => {
  const clock = clockFixture();
  const fixture = journalFixture();
  const result = await observeOnce({
    scope: SCOPE,
    settings: SETTINGS,
    readers: readerFixture(fixture.trace, clock),
    journal: fixture.journal,
    now: clock.now,
  });

  assert.equal(fixture.trace[0], "start", "no outbound reader may precede the durable attempt");
  for (const surface of OBSERVATION_SURFACES) {
    assert.equal(fixture.trace.filter((event) => event === `read:${surface}`).length, 1, surface);
    assert.ok(result.lastGood[surface], `${surface} has a complete payload reference`);
    assert.ok(fixture.payloads.has(result.lastGood[surface]!.payload.path), surface);
    assert.equal(result.surfaces[surface].status, "complete");
    assert.deepEqual(result.surfaces[surface].completeness, { pagination: "complete", snapshot: "not-atomic" });
  }
  assert.equal(fixture.completions.length, 1);
  assert.equal(fixture.completions[0], result);
  assert.equal(fixture.trace.at(-1), "close");
  assert.equal(fixture.trace.filter((event) => event === "close").length, 1);
  assert.equal(observationPassed(result), true);
});

test("observation start publication failure dispatches no read and is not returned as success", async () => {
  const clock = clockFixture();
  const fixture = journalFixture({ failStart: true });
  await assert.rejects(observeOnce({
    scope: SCOPE,
    settings: SETTINGS,
    readers: readerFixture(fixture.trace, clock),
    journal: fixture.journal,
    now: clock.now,
  }), { message: "synthetic start publication failure" });
  assert.deepEqual(fixture.trace, ["start"]);
  assert.equal(fixture.completions.length, 0);
});

test("observation payload publication failure escapes the API refusal classifier and closes the attempt", async () => {
  const clock = clockFixture();
  const fixture = journalFixture({ failPayload: true });
  await assert.rejects(observeOnce({
    scope: SCOPE,
    settings: SETTINGS,
    readers: readerFixture(fixture.trace, clock),
    journal: fixture.journal,
    now: clock.now,
  }), { message: "synthetic payload publication failure" });
  assert.equal(fixture.completions.length, 0);
  assert.equal(fixture.trace.at(-1), "close");
  assert.equal(fixture.trace.filter((event) => event === "close").length, 1);
});

test("observation completion publication failure stays failed and never advances prior successes", async () => {
  const clock = clockFixture();
  const first = journalFixture();
  const previous = await observeOnce({
    scope: SCOPE,
    settings: SETTINGS,
    readers: readerFixture(first.trace, clock),
    journal: first.journal,
    now: clock.now,
  });
  const fixture = journalFixture({ previousLastGood: previous.lastGood, failComplete: true });
  await assert.rejects(observeOnce({
    scope: SCOPE,
    settings: SETTINGS,
    readers: readerFixture(fixture.trace, clock),
    journal: fixture.journal,
    now: clock.now,
  }), { message: "synthetic completion publication failure" });
  assert.deepEqual(fixture.lastGood(), previous.lastGood);
  assert.equal(fixture.completions.length, 0);
  assert.equal(fixture.trace.at(-1), "close");
});

test("observation one-surface API refusal retains its previous payload and promotes healthy surfaces", async () => {
  const clock = clockFixture();
  const fixture = journalFixture();
  const first = await observeOnce({
    scope: SCOPE,
    settings: SETTINGS,
    readers: readerFixture(fixture.trace, clock),
    journal: fixture.journal,
    now: clock.now,
  });
  clock.advance(SETTINGS.cadenceMs);
  const second = await observeOnce({
    scope: SCOPE,
    settings: SETTINGS,
    readers: readerFixture(fixture.trace, clock, {
      issues: async () => { throw new ForgeError("github_forbidden", "RAW_SERVER_SENTINEL", {}); },
    }),
    journal: fixture.journal,
    now: clock.now,
  });

  assert.deepEqual(second.lastGood.issues, first.lastGood.issues, "the prior complete issues payload remains historical success");
  assert.equal(second.surfaces.issues.status, "unavailable");
  assert.equal(second.surfaces.issues.problem?.code, "github_forbidden");
  assert.equal(second.surfaces.issues.problem?.classification, "refused");
  assert.equal(second.surfaces.issues.payload, null);
  assert.notEqual(second.lastGood.pullRequests!.completedAt, first.lastGood.pullRequests!.completedAt);
  assert.notEqual(second.lastGood.defaultBranch!.completedAt, first.lastGood.defaultBranch!.completedAt);
  assert.equal(JSON.stringify(second).includes("RAW_SERVER_SENTINEL"), false, "raw upstream messages are not durable observation facts");
  assert.equal(fixture.completions.length, 2);
  assert.equal(observationPassed(second), false);
});

test("observation cancelled before dispatch never calls a reader or promotes a payload", async () => {
  const clock = clockFixture();
  const fixture = journalFixture();
  const stop = new AbortController();
  stop.abort();
  const result = await observeOnce({
    scope: SCOPE,
    settings: SETTINGS,
    readers: readerFixture(fixture.trace, clock),
    journal: fixture.journal,
    now: clock.now,
    signal: stop.signal,
  });
  assert.equal(fixture.trace.some((event) => event.startsWith("read:")), false);
  assert.deepEqual(result.lastGood, {});
  assert.equal(observationPassed(result), false);
  assert.ok(OBSERVATION_SURFACES.every((surface) => result.surfaces[surface].status === "cancelled"));
  assert.equal(fixture.trace.at(-1), "close");
});

test("observation cancellation during a reader discards its answer and skips remaining readers", async () => {
  const clock = clockFixture();
  const fixture = journalFixture();
  const stop = new AbortController();
  const result = await observeOnce({
    scope: SCOPE,
    settings: SETTINGS,
    readers: readerFixture(fixture.trace, clock, {
      pullRequests: async () => {
        stop.abort();
        return { status: "complete", payload: { revision: 1 }, completeness: { pagination: "complete", snapshot: "not-atomic" } };
      },
    }),
    journal: fixture.journal,
    now: clock.now,
    signal: stop.signal,
  });
  assert.deepEqual(fixture.trace.filter((event) => event.startsWith("read:")), ["read:pullRequests"]);
  assert.equal(fixture.payloads.size, 0);
  assert.deepEqual(result.lastGood, {});
  assert.ok(OBSERVATION_SURFACES.every((surface) => result.surfaces[surface].status === "cancelled"));
  assert.equal(observationPassed(result), false);
});

test("observation preserves partial deferred failed and missing surfaces as distinct non-success facts", async () => {
  const clock = clockFixture();
  const fixture = journalFixture();
  let budgetReads = 0;
  const result = await observeOnce({
    scope: SCOPE,
    settings: SETTINGS,
    readers: {
      pullRequests: async () => ({ status: "partial", problem: null }),
      issues: async () => {
        budgetReads += 1;
        throw new ForgeError("github_rate_limited", "RAW_BUDGET_SENTINEL", { resetAt: clock.now().toISOString() });
      },
      mergeQueue: async () => { throw new Error("RAW_UNEXPECTED_SENTINEL"); },
      pages: async () => ({ status: "unavailable", problem: null }),
    },
    journal: fixture.journal,
    now: clock.now,
  });
  assert.equal(result.surfaces.pullRequests.status, "partial");
  assert.equal(result.surfaces.issues.status, "deferred");
  assert.equal(result.surfaces.issues.problem?.classification, "budget");
  assert.equal(result.surfaces.issues.problem?.resetAt, clock.now().toISOString());
  assert.equal(result.surfaces.mergeQueue.status, "failed");
  assert.equal(result.surfaces.mergeQueue.problem?.reason, "unexpected-error");
  assert.equal(result.surfaces.pages.status, "unavailable");
  assert.equal(result.surfaces.defaultBranch.status, "unknown");
  assert.equal(result.surfaces.defaultBranch.problem?.reason, "not-observed");
  assert.ok(OBSERVATION_SURFACES.every((surface) => result.surfaces[surface].payload === null));
  assert.equal(JSON.stringify(result).includes("RAW_"), false);
  assert.deepEqual(result.lastGood, {});
  assert.equal(fixture.payloads.size, 0);
  assert.equal(budgetReads, 1, "the one-shot observer must not retry spent API budget");
  assert.equal(observationPassed(result), false);
});

test("observation malformed or noncanonical API results become failed facts without payload promotion", async () => {
  const malformed: readonly unknown[] = [
    { status: "complete", completeness: { pagination: "complete", snapshot: "not-atomic" } },
    { status: "complete", payload: { count: Number.NaN }, completeness: { pagination: "complete", snapshot: "not-atomic" } },
    { status: "complete", payload: { count: 1 }, completeness: { pagination: "partial", snapshot: "not-atomic" } },
    { status: "partial", problem: null, rawMessage: "RAW_MALFORMED_SENTINEL" },
  ];
  for (const value of malformed) {
    const clock = clockFixture();
    const fixture = journalFixture();
    const result = await observeOnce({
      scope: SCOPE, settings: SETTINGS,
      readers: { pullRequests: async () => value as Awaited<ReturnType<Reader>> },
      journal: fixture.journal, now: clock.now,
    });
    assert.equal(result.surfaces.pullRequests.status, "failed");
    assert.equal(result.surfaces.pullRequests.problem?.reason, "unexpected-error");
    assert.equal(result.surfaces.pullRequests.problem?.code, null);
    assert.equal(result.surfaces.pullRequests.payload, null);
    assert.equal(fixture.payloads.size, 0);
    assert.deepEqual(result.lastGood, {});
    assert.equal(JSON.stringify(result).includes("RAW_MALFORMED_SENTINEL"), false);
    assert.equal(observationPassed(result), false);
  }
});

function registeredProblemFixture(): ObservationProblem {
  const metadata = forgeCodeMetadata("github_forbidden");
  assert.ok(metadata);
  return { ...metadata, resetAt: null, retryAfterSeconds: null, reason: "forge" };
}

async function assertUnregisteredProblemRefused(value: unknown): Promise<void> {
  const clock = clockFixture();
  const fixture = journalFixture();
  const known = registeredProblemFixture();
  const baseline = await observeOnce({
    scope: SCOPE, settings: SETTINGS,
    readers: { pullRequests: async () => ({ status: "unavailable", problem: known }) },
    journal: fixture.journal, now: clock.now,
  });
  assert.equal(baseline.surfaces.pullRequests.status, "unavailable", "the registered tuple is accepted before the single-field fault");
  assert.deepEqual(baseline.surfaces.pullRequests.problem, known);
  assert.throws(() => parseObservationCompletion({
    ...baseline,
    surfaces: { ...baseline.surfaces, pullRequests: { ...baseline.surfaces.pullRequests, problem: value } },
  }), "persisted protocol tuples must pass the same canonical registry boundary");
  const rejected = await observeOnce({
    scope: SCOPE, settings: SETTINGS,
    readers: { pullRequests: async () => ({ status: "unavailable", problem: value }) as Awaited<ReturnType<Reader>> },
    journal: fixture.journal, now: clock.now,
  });
  assert.equal(rejected.surfaces.pullRequests.status, "failed");
  assert.deepEqual(rejected.surfaces.pullRequests.problem, {
    code: null, classification: null, retryable: null, resetAt: null, retryAfterSeconds: null, reason: "unexpected-error",
  });
  assert.equal(rejected.surfaces.pullRequests.payload, null);
  assert.equal(fixture.payloads.size, 0);
  assert.deepEqual(rejected.lastGood, {});
  assert.equal(JSON.stringify(rejected).includes("RAW_"), false);
  assert.equal(fixture.completions.length, 2);
  assert.equal(observationPassed(rejected), false);
}

test("observation refuses unknown serialized Forge codes and inherited registry names", async () => {
  for (const unknown of [undefined, null, 42, {}, "constructor", "__proto__", "toString", "RAW_UNREGISTERED_FORGE_CODE"]) {
    assert.equal(forgeCodeMetadata(unknown), undefined);
  }
  await assertUnregisteredProblemRefused({ ...registeredProblemFixture(), code: "RAW_UNREGISTERED_FORGE_CODE" });
});

test("observation refuses a serialized Forge class contradicting its registered code", async () => {
  const known = registeredProblemFixture();
  const different = forgeCodeMetadata("github_rate_limited");
  assert.ok(different);
  assert.notEqual(known.classification, different.classification);
  await assertUnregisteredProblemRefused({ ...known, classification: different.classification });
});

test("observation refuses serialized retryability contradicting its registered Forge code", async () => {
  const known = registeredProblemFixture();
  assert.equal(typeof known.retryable, "boolean");
  await assertUnregisteredProblemRefused({ ...known, retryable: !known.retryable });
});

test("observation derives genuine Forge errors from registered codes despite mutable class and retry fields", async () => {
  for (const [code, alternate] of [["github_forbidden", "github_rate_limited"], ["github_rate_limited", "github_forbidden"]] as const) {
    const metadata = forgeCodeMetadata(code);
    const substituted = forgeCodeMetadata(alternate);
    assert.ok(metadata);
    assert.ok(substituted);
    assert.notEqual(metadata.classification, substituted.classification);
    assert.notEqual(metadata.retryable, substituted.retryable);
    const clock = clockFixture();
    const fixture = journalFixture();
    const baseline = await observeOnce({
      scope: SCOPE, settings: SETTINGS, readers: { pullRequests: async () => { throw new ForgeError(code, "RAW_BASELINE_ERROR"); } },
      journal: fixture.journal, now: clock.now,
    });
    const error = new ForgeError(code, "RAW_MUTATED_ERROR");
    Object.assign(error, { forgeClass: substituted.classification, retryable: substituted.retryable });
    assert.equal(error.forgeClass, substituted.classification, "the fixture genuinely changed the error object");
    assert.equal(error.retryable, substituted.retryable);
    const result = await observeOnce({
      scope: SCOPE, settings: SETTINGS, readers: { pullRequests: async () => { throw error; } },
      journal: fixture.journal, now: clock.now,
    });
    assert.equal(result.surfaces.pullRequests.status, baseline.surfaces.pullRequests.status);
    assert.deepEqual(result.surfaces.pullRequests.problem, { ...metadata, resetAt: null, retryAfterSeconds: null, reason: "forge" });
    assert.equal(JSON.stringify(result).includes("RAW_"), false);
    assert.equal(result.surfaces.pullRequests.payload, null);
    assert.deepEqual(result.lastGood, {});
  }
  const clock = clockFixture();
  const fixture = journalFixture();
  for (const field of ["resetAt", "retryAfterSeconds"] as const) {
    const hostile = new ForgeError("github_rate_limited", "RAW_HOSTILE_FACT_ERROR");
    const facts = Object.defineProperty({}, field, { get: () => { throw new Error("RAW_FACT_GETTER_ERROR"); } });
    Object.defineProperty(hostile, "facts", { value: facts });
    const hostileResult = await observeOnce({
      scope: SCOPE, settings: SETTINGS, readers: { pullRequests: async () => { throw hostile; } },
      journal: journalFixture().journal, now: clockFixture().now,
    });
    assert.equal(hostileResult.surfaces.pullRequests.status, "deferred", field);
    assert.deepEqual(hostileResult.surfaces.pullRequests.problem, { ...forgeCodeMetadata("github_rate_limited"), resetAt: null, retryAfterSeconds: null, reason: "forge" });
    assert.equal(JSON.stringify(hostileResult).includes("RAW_"), false);
    assert.deepEqual(hostileResult.lastGood, {});
  }
  const unregistered = new ForgeError("github_forbidden", "RAW_UNREGISTERED_ERROR");
  Object.assign(unregistered, { forgeCode: "RAW_UNREGISTERED_FORGE_CODE" });
  const result = await observeOnce({
    scope: SCOPE, settings: SETTINGS, readers: { pullRequests: async () => { throw unregistered; } },
    journal: fixture.journal, now: clock.now,
  });
  assert.equal(result.surfaces.pullRequests.status, "failed");
  assert.equal(result.surfaces.pullRequests.problem?.code, null);
  assert.equal(result.surfaces.pullRequests.problem?.classification, null);
  assert.equal(result.surfaces.pullRequests.problem?.retryable, null);
  assert.equal(JSON.stringify(result).includes("RAW_"), false);
});

test("observation a backwards clock refuses promotion and does not dispatch later readers", async () => {
  const clock = clockFixture();
  const fixture = journalFixture();
  const result = await observeOnce({
    scope: SCOPE,
    settings: SETTINGS,
    readers: readerFixture(fixture.trace, clock, {
      pullRequests: async () => {
        clock.advance(-2);
        return { status: "complete", payload: { revision: 1 }, completeness: { pagination: "complete", snapshot: "not-atomic" } };
      },
    }),
    journal: fixture.journal,
    now: clock.now,
  });
  assert.equal(result.clock, "rollback");
  assert.deepEqual(fixture.trace.filter((event) => event.startsWith("read:")), ["read:pullRequests"]);
  assert.ok(OBSERVATION_SURFACES.every((surface) => result.surfaces[surface].status === "unknown"));
  assert.deepEqual(result.lastGood, {});
  assert.equal(fixture.payloads.size, 0);
  assert.equal(observationPassed(result), false);
});

test("observation an unreadable clock cannot turn missing timestamps into fresh success", async () => {
  const fixture = journalFixture();
  const result = await observeOnce({
    scope: SCOPE,
    settings: SETTINGS,
    readers: {},
    journal: fixture.journal,
    now: () => new Date(Number.NaN),
  });
  assert.equal(result.clock, "unreadable");
  assert.equal(result.startedAt, null);
  assert.equal(result.completedAt, null);
  assert.deepEqual(result.lastGood, {});
  assert.ok(OBSERVATION_SURFACES.every((surface) => result.surfaces[surface].problem?.reason === "clock-unreadable"));
  assert.equal(observationPassed(result), false);
});

async function assertFinalClockDemotion(kind: "rollback" | "unreadable"): Promise<void> {
  const clock = clockFixture();
  const fixture = journalFixture();
  const first = await observeOnce({ scope: SCOPE, settings: SETTINGS, readers: readerFixture(fixture.trace, clock), journal: fixture.journal, now: clock.now });
  clock.advance(SETTINGS.cadenceMs);
  let finalReaderReturned = false;
  let clocksAfterFinalReader = 0;
  const finalSurface = OBSERVATION_SURFACES.at(-1)!;
  const now = (): Date => {
    if (finalReaderReturned) {
      clocksAfterFinalReader += 1;
      // The first clock closes the last surface; the next closes the attempt.
      if (clocksAfterFinalReader > 1) return kind === "unreadable" ? new Date(Number.NaN) : new Date(0);
    }
    return clock.now();
  };
  const second = await observeOnce({
    scope: SCOPE,
    settings: SETTINGS,
    readers: readerFixture(fixture.trace, clock, {
      [finalSurface]: async () => {
        finalReaderReturned = true;
        return { status: "complete", payload: { revision: 2 }, completeness: { pagination: "complete", snapshot: "not-atomic" } };
      },
    }),
    journal: fixture.journal,
    now,
  });
  assert.equal(second.clock, kind);
  assert.deepEqual(second.lastGood, first.lastGood, "an unstable final clock cannot publish any newly promoted success");
  assert.ok(OBSERVATION_SURFACES.every((surface) => second.surfaces[surface].status === "unknown"));
  assert.equal(observationPassed(second), false);
  assert.equal(fixture.completions.length, 2, "the failed attempt remains a durable completion");
}

test("observation final clock rollback demotes every new success and retains the prior interval", async () => {
  await assertFinalClockDemotion("rollback");
});

test("observation final unreadable clock demotes every new success and retains the prior interval", async () => {
  await assertFinalClockDemotion("unreadable");
});

test("observation freshness separates age scope failure interval and missing success", async () => {
  const clock = clockFixture();
  const fixture = journalFixture();
  const completion = await observeOnce({ scope: SCOPE, settings: SETTINGS, readers: readerFixture(fixture.trace, clock), journal: fixture.journal, now: clock.now });
  const success = completion.lastGood.pullRequests!;
  const completed = Date.parse(success.completedAt);
  const scopeHash = observationScopeHash(SCOPE);
  assert.deepEqual(observationFreshness(undefined, scopeHash, SETTINGS, clock.now()), { state: "unknown", ageMs: null, reason: "never-succeeded" });
  assert.deepEqual(observationFreshness(success, scopeHash, SETTINGS, new Date(completed + SETTINGS.staleAfterMs)), { state: "fresh", ageMs: SETTINGS.staleAfterMs, reason: null });
  assert.deepEqual(observationFreshness(success, scopeHash, SETTINGS, new Date(completed + SETTINGS.staleAfterMs + 1)), { state: "stale", ageMs: SETTINGS.staleAfterMs + 1, reason: null });
  assert.deepEqual(observationFreshness(success, observationScopeHash({ ...SCOPE, branch: "other" }), SETTINGS, clock.now()), { state: "historical", ageMs: null, reason: "scope-changed" });
  assert.deepEqual(observationFreshness(success, scopeHash, SETTINGS, new Date(completed - 1)), { state: "unknown", ageMs: null, reason: "clock-rollback" });
  assert.deepEqual(observationFreshness(success, scopeHash, SETTINGS, new Date(Number.NaN)), { state: "unknown", ageMs: null, reason: "clock-unreadable" });
  assert.deepEqual(observationFreshness(success, scopeHash, SETTINGS, clock.now(), { startedAt: completion.startedAt, completedAt: completion.completedAt, clock: "rollback" }), { state: "unknown", ageMs: null, reason: "clock-rollback" });
  assert.deepEqual(observationFreshness(success, scopeHash, SETTINGS, clock.now(), { startedAt: completion.startedAt, completedAt: completion.completedAt, clock: "unreadable" }), { state: "unknown", ageMs: null, reason: "clock-unreadable" });
  assert.deepEqual(observationFreshness(success, scopeHash, SETTINGS, clock.now(), { startedAt: completion.startedAt, completedAt: new Date(clock.now().getTime() + 1).toISOString(), clock: "forward" }), { state: "unknown", ageMs: null, reason: "clock-rollback" });
});

test("observation changing configuration provenance never promotes retained data into the new scope", async () => {
  const clock = clockFixture();
  const fixture = journalFixture();
  const first = await observeOnce({ scope: SCOPE, settings: SETTINGS, readers: readerFixture(fixture.trace, clock), journal: fixture.journal, now: clock.now });
  const changedScope = { ...SCOPE, sourceHash: sha256("different qualified source") };
  const second = await observeOnce({ scope: changedScope, settings: SETTINGS, readers: {}, journal: fixture.journal, now: clock.now });
  assert.deepEqual(second.lastGood, first.lastGood);
  assert.notEqual(second.scopeHash, first.scopeHash);
  assert.equal(observationFreshness(second.lastGood.defaultBranch, second.scopeHash, SETTINGS, clock.now(), second).state, "historical");
  assert.equal(second.surfaces.defaultBranch.status, "unknown");
  assert.equal(observationPassed(second), false);
});

test("observation scope identity binds endpoint repository branch principal permissions configuration and source", () => {
  const original = observationScopeHash(SCOPE);
  const changes: readonly ObservationScope[] = [
    { ...SCOPE, endpoint: "https://api.example.invalid" },
    { ...SCOPE, repository: "fixture/other" },
    { ...SCOPE, branch: "other" },
    { ...SCOPE, principal: "fixture:other-read-only" },
    { ...SCOPE, permissions: { metadata: "read" } },
    { ...SCOPE, configurationHash: sha256("different configuration") },
    { ...SCOPE, sourceHash: sha256("different source") },
  ];
  const identities = changes.map(observationScopeHash);
  assert.ok(identities.every((identity) => identity !== original));
  assert.equal(new Set(identities).size, changes.length);
});

test("observation forwards the same cancellation signal to every selected read port", async () => {
  const clock = clockFixture();
  const fixture = journalFixture();
  const stop = new AbortController();
  const selected: Surface[] = [];
  const readers = Object.fromEntries(OBSERVATION_SURFACES.map((surface) => [surface, async (signal?: AbortSignal) => {
    assert.equal(signal, stop.signal, surface);
    selected.push(surface);
    return { status: "complete", payload: { surface }, completeness: { pagination: "complete", snapshot: "not-atomic" } };
  }])) as ObserveOptions["readers"];
  const result = await observeOnce({ scope: SCOPE, settings: SETTINGS, readers, journal: fixture.journal, now: clock.now, signal: stop.signal });
  assert.deepEqual(selected, [...OBSERVATION_SURFACES]);
  assert.equal(observationPassed(result), true);
});

test("observation snapshots scope reader identities and clock callback before awaiting the first reader", async () => {
  const clock = clockFixture();
  const fixture = journalFixture();
  const gate = heldReaderFixture();
  const mutableScope = { ...SCOPE, permissions: { ...SCOPE.permissions } };
  const readers = { ...readerFixture(fixture.trace, clock, { pullRequests: gate.reader }) };
  let substitutedReads = 0;
  const options = { scope: mutableScope, settings: { ...SETTINGS }, readers, journal: fixture.journal, now: clock.now };
  const running = observeOnce(options);
  try {
    await Promise.race([gate.entered, running.then(() => assert.fail("the attempt completed before its held reader was released"))]);
    mutableScope.branch = "substituted-branch";
    mutableScope.permissions["issues"] = "read";
    readers.issues = async () => {
      substitutedReads += 1;
      throw new Error("substituted reader must not run");
    };
    options.now = () => new Date(Number.NaN);
  } finally { gate.release(); }
  const completion = await running;
  assert.equal(completion.scopeHash, observationScopeHash(SCOPE));
  assert.deepEqual(completion.scope, SCOPE);
  assert.equal(completion.clock, "forward");
  assert.equal(observationPassed(completion), true);
  assert.equal(substitutedReads, 0);
  assert.equal(fixture.trace.filter((event) => event === "read:issues").length, 1);
});

test("observation replacing a cancelled signal while awaiting a reader cannot revive the attempt", async () => {
  const clock = clockFixture();
  const fixture = journalFixture();
  const gate = heldReaderFixture();
  const original = new AbortController();
  const replacement = new AbortController();
  const options = {
    scope: SCOPE, settings: SETTINGS, readers: readerFixture(fixture.trace, clock, { pullRequests: gate.reader }),
    journal: fixture.journal, now: clock.now, signal: original.signal,
  };
  const running = observeOnce(options);
  try {
    await Promise.race([gate.entered, running.then(() => assert.fail("the attempt completed before its held reader was released"))]);
    original.abort();
    options.signal = replacement.signal;
  } finally { gate.release(); }
  const completion = await running;
  assert.ok(OBSERVATION_SURFACES.every((surface) => completion.surfaces[surface].status === "cancelled"));
  assert.deepEqual(completion.lastGood, {});
  assert.deepEqual(fixture.trace.filter((event) => event.startsWith("read:")), ["read:pullRequests"]);
  assert.equal(observationPassed(completion), false);
});

function stateFixture(): Readonly<{
  directory: string;
  registry: ReturnType<typeof repositoryRegistry>;
  clock: ReturnType<typeof clockFixture>;
}> {
  const directory = createTempDir("forge-observation-state-");
  return { directory, registry: repositoryRegistry(directory), clock: clockFixture() };
}

function statePathFacts(paths: ReturnType<typeof observationStatePaths>): unknown {
  return Object.fromEntries(Object.entries(paths).map(([kind, path]) => {
    if (!existsSync(path)) return [kind, null];
    const stats = lstatSync(path, { bigint: true });
    return [kind, { identity: pinnedPathIdentity(stats), sha256: stats.isFile() ? sha256(readFileSync(path)) : null }];
  }));
}

test("observation state inspection creates nothing in an absent owned registry", () => {
  withAdmittedNodeRuntime(configuredRuntimeAdmission(), () => {
    const fixture = stateFixture();
    const before = pinnedPathIdentity(lstatSync(fixture.directory, { bigint: true }));
    const entries = readdirSync(fixture.directory);
    assert.equal(inspectObservationState(fixture.registry, observationScopeHash(SCOPE)), null);
    assert.deepEqual(readdirSync(fixture.directory), entries);
    assert.deepEqual(pinnedPathIdentity(lstatSync(fixture.directory, { bigint: true })), before);
  });
});

test("observation state completion survives journal recreation and inspection changes no current metadata", async () => {
  await withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
    const fixture = stateFixture();
    const completion = await observeOnce({
      scope: SCOPE, settings: SETTINGS, readers: readerFixture([], fixture.clock),
      journal: createObservationJournal({ registry: fixture.registry }), now: fixture.clock.now,
    });
    const paths = observationStatePaths(fixture.registry, completion.scopeHash);
    const before = statePathFacts(paths);
    const selected = inspectObservationState(fixture.registry, completion.scopeHash);
    assert.ok(selected);
    assert.equal(selected.attemptId, completion.attemptId);
    assert.equal(selected.startPublished, true);
    assert.deepEqual(selected.completion, completion);
    assert.equal(selected.summaryStale, false);
    const current = fixtureJsonRecord(readFileSync(paths.current, "utf8"));
    for (const path of [paths.current, paths.summary, join(paths.root, String(current["startPath"])), join(paths.root, String(current["completionPath"]))]) {
      const bytes = readFileSync(path);
      assert.equal(bytes.toString("utf8"), `${canonicalJson(fixtureJsonRecord(bytes.toString("utf8")))}\n`, "the real production adapter writes the immutable owner's exact JSON-line framing");
    }
    assert.deepEqual(statePathFacts(paths), before, "status must not create a lock or refresh derived state");
    assert.ok(OBSERVATION_SURFACES.every((surface) => {
      const reference = completion.lastGood[surface]!.payload;
      const payload = readObservationPayload(fixture.registry, completion.scopeHash, reference);
      assert.deepEqual(payload, { surface, revision: 1 });
      const bytes = readFileSync(join(paths.root, reference.path));
      assert.equal(bytes.toString("utf8"), `${canonicalJson(payload)}\n`);
      assert.equal(reference.sha256, sha256(bytes));
      return true;
    }));
    const later = await observeOnce({
      scope: SCOPE, settings: SETTINGS, readers: {},
      journal: createObservationJournal({ registry: fixture.registry }), now: fixture.clock.now,
    });
    assert.deepEqual(later.lastGood, completion.lastGood, "a new journal instance resumes the selected success ledger");
  });
});

test("observation state never hides a selected newer failure behind its older successful summary", async () => {
  await withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
    const fixture = stateFixture();
    const journal = createObservationJournal({ registry: fixture.registry });
    const first = await observeOnce({ scope: SCOPE, settings: SETTINGS, readers: readerFixture([], fixture.clock), journal, now: fixture.clock.now });
    fixture.clock.advance(SETTINGS.cadenceMs);
    const failedReaders = Object.fromEntries(OBSERVATION_SURFACES.map((surface) => [surface, async () => {
      throw new ForgeError("github_forbidden", "RAW_SELECTED_FAILURE_SENTINEL");
    }])) as ObserveOptions["readers"];
    const second = await observeOnce({ scope: SCOPE, settings: SETTINGS, readers: failedReaders, journal, now: fixture.clock.now });
    const selected = inspectObservationState(fixture.registry, second.scopeHash);
    assert.ok(selected?.completion);
    assert.notEqual(selected.attemptId, first.attemptId);
    assert.equal(selected.attemptId, second.attemptId);
    assert.equal(observationPassed(selected.completion), false);
    assert.ok(OBSERVATION_SURFACES.every((surface) => selected.completion!.surfaces[surface].status === "unavailable"));
    assert.deepEqual(selected.completion.lastGood, first.lastGood);
    assert.equal(selected.summaryStale, false);
    assert.equal(JSON.stringify(selected).includes("RAW_SELECTED_FAILURE_SENTINEL"), false);
  });
});

test("observation state summary publication failure returns failure while preserving the authoritative completion", async () => {
  await withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
    const fixture = stateFixture();
    const scopeHash = observationScopeHash(SCOPE);
    const paths = observationStatePaths(fixture.registry, scopeHash);
    const failure = new Error("synthetic summary publication failure");
    let failSummary = false;
    let failures = 0;
    const journal = createObservationJournal({
      registry: fixture.registry,
      atomicWriter: (path, content, options) => {
        if (path === paths.summary && failSummary) {
          failures += 1;
          return { success: false, reason: failure.message, error: failure };
        }
        return atomicWriteFile(path, content, options);
      },
    });
    const first = await observeOnce({ scope: SCOPE, settings: SETTINGS, readers: readerFixture([], fixture.clock), journal, now: fixture.clock.now });
    fixture.clock.advance(SETTINGS.cadenceMs);
    failSummary = true;
    await assert.rejects(observeOnce({
      scope: SCOPE, settings: SETTINGS,
      readers: readerFixture([], fixture.clock, { defaultBranch: async () => ({ status: "complete", payload: { surface: "defaultBranch", revision: 2 }, completeness: { pagination: "not-applicable", snapshot: "not-atomic" } }) }),
      journal, now: fixture.clock.now,
    }), (error: unknown) => error === failure);
    const selected = inspectObservationState(fixture.registry, scopeHash);
    assert.ok(selected?.completion);
    assert.notEqual(selected.attemptId, first.attemptId);
    assert.equal(selected.summaryStale, true);
    assert.equal(selected.startPublished, true);
    assert.equal(observationPassed(selected.completion), true, "the receipt is complete even though the command must report persistence failure");
    assert.deepEqual(readObservationPayload(fixture.registry, scopeHash, selected.completion.lastGood.defaultBranch!.payload), { surface: "defaultBranch", revision: 2 });
    assert.equal(failures, 1, "summary failure is not retried or swallowed");
  });
});

test("observation state immutable completion failure selects an incomplete attempt and retains prior successes", async () => {
  await withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
    const fixture = stateFixture();
    const failure = new Error("synthetic immutable completion failure");
    const recoveryFailure = new Error("synthetic unknown outcome publication failure");
    let failCompletion = false;
    let failRecovery = false;
    const recovery: { path?: string; bytes?: Buffer } = {};
    const journal = createObservationJournal({
      registry: fixture.registry,
      immutableWriter: (authority, request, hooks) => {
        if (failCompletion && request.mode === "exclusive-path" && request.path.endsWith(`/${OBSERVATION_STATE_FILES.completion}`)) throw failure;
        if (request.mode === "exclusive-path" && request.path.endsWith(`/${OBSERVATION_STATE_FILES.outcomeUnknown}`)) {
          if (failRecovery) throw recoveryFailure;
          recovery.path = join(authority.absoluteRoot, request.path);
          recovery.bytes = Buffer.from(request.bytes);
        }
        return writeImmutableEvidence(authority, request, hooks);
      },
    });
    const first = await observeOnce({ scope: SCOPE, settings: SETTINGS, readers: readerFixture([], fixture.clock), journal, now: fixture.clock.now });
    fixture.clock.advance(SETTINGS.cadenceMs);
    failCompletion = true;
    await assert.rejects(observeOnce({ scope: SCOPE, settings: SETTINGS, readers: readerFixture([], fixture.clock), journal, now: fixture.clock.now }), (error: unknown) => error === failure);
    const selected = inspectObservationState(fixture.registry, first.scopeHash);
    assert.ok(selected);
    assert.notEqual(selected.attemptId, first.attemptId);
    assert.equal(selected.completion, null);
    assert.equal(selected.startPublished, true);
    assert.equal(selected.summaryStale, true);
    assert.deepEqual(selected.previousLastGood, first.lastGood);
    failCompletion = false;
    failRecovery = true;
    const trace: string[] = [];
    await assert.rejects(observeOnce({ scope: SCOPE, settings: SETTINGS, readers: readerFixture(trace, fixture.clock), journal, now: fixture.clock.now }), (error: unknown) => error === recoveryFailure);
    assert.deepEqual(trace, [], "failure to preserve the incomplete attempt must prevent new outbound reads");
    assert.equal(inspectObservationState(fixture.registry, first.scopeHash)?.attemptId, selected.attemptId, "failed recovery must not advance the selector");
    failRecovery = false;
    const resumed = await observeOnce({ scope: SCOPE, settings: SETTINGS, readers: {}, journal, now: fixture.clock.now });
    assert.notEqual(resumed.attemptId, selected.attemptId, "lock cleanup permits a later distinct attempt");
    assert.deepEqual(resumed.lastGood, first.lastGood, "a missing completion cannot erase previous successes");
    assert.ok(recovery.path);
    assert.ok(recovery.bytes);
    assert.deepEqual(readFileSync(recovery.path), recovery.bytes, "the previous unknown outcome must exist as immutable evidence before advancement");
    const recovered = fixtureJsonRecord(recovery.bytes.toString("utf8"));
    assert.equal(recovered["outcome"], "unknown");
    assert.equal(recovered["attemptId"], selected.attemptId);
    assert.equal(recovered["startPublished"], true);
    assert.deepEqual(recovered["start"], selected.start);
    assert.deepEqual(recovered["previousLastGood"], first.lastGood);
  });
});

test("observation state holds one nonwaiting same-scope lock through the entire awaited attempt", async () => {
  await withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
    const fixture = stateFixture();
    const gate = heldReaderFixture();
    const first = observeOnce({
      scope: SCOPE, settings: SETTINGS, readers: readerFixture([], fixture.clock, { pullRequests: gate.reader }),
      journal: createObservationJournal({ registry: fixture.registry }), now: fixture.clock.now,
    });
    const competingReads: string[] = [];
    try {
      await Promise.race([gate.entered, first.then(() => assert.fail("the attempt completed before its held reader was released"))]);
      await assert.rejects(observeOnce({
        scope: SCOPE, settings: SETTINGS, readers: readerFixture(competingReads, fixture.clock),
        journal: createObservationJournal({ registry: fixture.registry }), now: fixture.clock.now,
      }), errorCode("observation_attempt_busy"));
      assert.deepEqual(competingReads, []);
    } finally { gate.release(); }
    const completion = await first;
    assert.equal(observationPassed(completion), true);
    assert.equal(inspectObservationState(fixture.registry, completion.scopeHash)?.attemptId, completion.attemptId);
  });
});

test("observation state an unsafe or unreadable derived summary cannot hide its immutable completion", async () => {
  await withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
    for (const fault of ["symbolic", "unreadable"] as const) {
      const fixture = stateFixture();
      const completion = await observeOnce({
        scope: SCOPE, settings: SETTINGS, readers: readerFixture([], fixture.clock),
        journal: createObservationJournal({ registry: fixture.registry }), now: fixture.clock.now,
      });
      const paths = observationStatePaths(fixture.registry, completion.scopeHash);
      assert.ok(lstatSync(paths.summary).isFile(), "the generated summary is valid before the targeted fault");
      if (fault === "symbolic") {
        unlinkSync(paths.summary);
        symlinkSync(paths.current, paths.summary);
        assert.equal(lstatSync(paths.summary).isSymbolicLink(), true);
      } else {
        chmodSync(paths.summary, 0);
        assert.equal(lstatSync(paths.summary).mode & 0o777, 0);
      }
      const selected = inspectObservationState(fixture.registry, completion.scopeHash);
      assert.ok(selected);
      assert.deepEqual(selected.completion, completion, fault);
      assert.equal(selected.summaryStale, true, fault);
      assert.equal(selected.attemptId, completion.attemptId);
    }
  });
});

test("observation state refuses current pointers that do not bind the selected attempt and receipt role", async () => {
  await withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
    const fixture = stateFixture();
    const completion = await observeOnce({
      scope: SCOPE, settings: SETTINGS, readers: readerFixture([], fixture.clock),
      journal: createObservationJournal({ registry: fixture.registry }), now: fixture.clock.now,
    });
    const paths = observationStatePaths(fixture.registry, completion.scopeHash);
    const original = readFileSync(paths.current, "utf8");
    const current = fixtureJsonRecord(original);
    const otherAttempt = "00000000-0000-4000-8000-000000000099";
    for (const field of ["startPath", "completionPath", "outcomeUnknownPath"] as const) {
      assert.equal(typeof current[field], "string");
      const originalPath = current[field] as string;
      const wrongAttempt = originalPath.replace(completion.attemptId, otherAttempt);
      const wrongRole = field === "startPath" ? current["completionPath"] : current["startPath"];
      for (const replacement of [wrongAttempt, wrongRole]) {
        assert.notEqual(replacement, originalPath);
        const written = atomicWriteFile(paths.current, `${canonicalJson({ ...current, [field]: replacement })}\n`, { requiredMode: PRIVATE_STATE_FILE_MODE, durable: true, createParentDirectories: false });
        assert.equal(written.success, true, "only the owned selector fixture is changed");
        assert.throws(() => inspectObservationState(fixture.registry, completion.scopeHash), errorCode("observation_current_pointer_mismatch"), field);
      }
    }
    assert.equal(atomicWriteFile(paths.current, original, { requiredMode: PRIVATE_STATE_FILE_MODE, durable: true, createParentDirectories: false }).success, true);
    assert.deepEqual(inspectObservationState(fixture.registry, completion.scopeHash)?.completion, completion);
  });
});

test("observation state refuses missing or corrupted successful payloads instead of exposing usable freshness", async () => {
  await withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
    for (const fault of ["missing", "corrupt"] as const) {
      const fixture = stateFixture();
      const completion = await observeOnce({
        scope: SCOPE, settings: SETTINGS, readers: readerFixture([], fixture.clock),
        journal: createObservationJournal({ registry: fixture.registry }), now: fixture.clock.now,
      });
      const reference = completion.lastGood.defaultBranch!.payload;
      const payload = join(observationStatePaths(fixture.registry, completion.scopeHash).root, reference.path);
      assert.equal(sha256(readFileSync(payload)), reference.sha256, "the original payload is valid before the targeted fault");
      if (fault === "missing") {
        unlinkSync(payload);
        assert.equal(existsSync(payload), false);
      } else {
        const written = atomicWriteFile(payload, `${canonicalJson({ syntheticCorruption: true })}\n`, { requiredMode: PRIVATE_STATE_FILE_MODE, durable: true, createParentDirectories: false });
        assert.equal(written.success, true);
        assert.notEqual(sha256(readFileSync(payload)), reference.sha256);
      }
      assert.throws(() => inspectObservationState(fixture.registry, completion.scopeHash), errorCode(fault === "missing" ? "observation_payload_missing" : "receipt_content_address_mismatch"));
    }
  });
});

test("observation state refuses an incomplete selector whose retained prior payload is missing", async () => {
  await withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
    const fixture = stateFixture();
    let failCompletion = false;
    const failure = new Error("synthetic completion failure before retained-payload fault");
    const journal = createObservationJournal({
      registry: fixture.registry,
      immutableWriter: (authority, request, hooks) => {
        if (failCompletion && request.mode === "exclusive-path" && request.path.endsWith(`/${OBSERVATION_STATE_FILES.completion}`)) throw failure;
        return writeImmutableEvidence(authority, request, hooks);
      },
    });
    const first = await observeOnce({ scope: SCOPE, settings: SETTINGS, readers: readerFixture([], fixture.clock), journal, now: fixture.clock.now });
    failCompletion = true;
    await assert.rejects(observeOnce({ scope: SCOPE, settings: SETTINGS, readers: {}, journal, now: fixture.clock.now }), (error: unknown) => error === failure);
    assert.equal(inspectObservationState(fixture.registry, first.scopeHash)?.completion, null);
    const reference = first.lastGood.issues!.payload;
    const payload = join(observationStatePaths(fixture.registry, first.scopeHash).root, reference.path);
    assert.equal(sha256(readFileSync(payload)), reference.sha256);
    unlinkSync(payload);
    assert.throws(() => inspectObservationState(fixture.registry, first.scopeHash), errorCode("observation_payload_missing"));
  });
});

test("observation state failed start publication remains selected unknown and dispatches no API", async () => {
  await withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
    const fixture = stateFixture();
    const first = await observeOnce({ scope: SCOPE, settings: SETTINGS, readers: readerFixture([], fixture.clock), journal: createObservationJournal({ registry: fixture.registry }), now: fixture.clock.now });
    const failure = new Error("synthetic immutable start failure");
    const trace: string[] = [];
    const journal = createObservationJournal({
      registry: fixture.registry,
      immutableWriter: (authority, request, hooks) => {
        if (request.mode === "exclusive-path" && request.path.endsWith(`/${OBSERVATION_STATE_FILES.start}`)) throw failure;
        return writeImmutableEvidence(authority, request, hooks);
      },
    });
    await assert.rejects(observeOnce({ scope: SCOPE, settings: SETTINGS, readers: readerFixture(trace, fixture.clock), journal, now: fixture.clock.now }), (error: unknown) => error === failure);
    const selected = inspectObservationState(fixture.registry, first.scopeHash);
    assert.ok(selected);
    assert.notEqual(selected.attemptId, first.attemptId);
    assert.equal(selected.startPublished, false);
    assert.equal(selected.completion, null);
    assert.equal(selected.summaryStale, true);
    assert.deepEqual(selected.previousLastGood, first.lastGood);
    assert.deepEqual(trace, []);
  });
});

test("observation state failed selector publication preserves the prior selected attempt and dispatches no API", async () => {
  await withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
    const fixture = stateFixture();
    const first = await observeOnce({ scope: SCOPE, settings: SETTINGS, readers: readerFixture([], fixture.clock), journal: createObservationJournal({ registry: fixture.registry }), now: fixture.clock.now });
    const paths = observationStatePaths(fixture.registry, first.scopeHash);
    const failure = new Error("synthetic selector publication failure");
    const trace: string[] = [];
    const journal = createObservationJournal({
      registry: fixture.registry,
      atomicWriter: (path, content, options) => path === paths.current
        ? { success: false, reason: failure.message, error: failure }
        : atomicWriteFile(path, content, options),
    });
    await assert.rejects(observeOnce({ scope: SCOPE, settings: SETTINGS, readers: readerFixture(trace, fixture.clock), journal, now: fixture.clock.now }), (error: unknown) => error === failure);
    const selected = inspectObservationState(fixture.registry, first.scopeHash);
    assert.equal(selected?.attemptId, first.attemptId);
    assert.deepEqual(selected?.completion, first);
    assert.deepEqual(trace, []);
  });
});

test("observation state scopes have separate selectors and explicit historical reads", async () => {
  await withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
    const fixture = stateFixture();
    const journal = createObservationJournal({ registry: fixture.registry });
    const first = await observeOnce({ scope: SCOPE, settings: SETTINGS, readers: readerFixture([], fixture.clock), journal, now: fixture.clock.now });
    const changed = { ...SCOPE, configurationHash: sha256("new configured observer scope") };
    const changedHash = observationScopeHash(changed);
    assert.equal(inspectObservationState(fixture.registry, changedHash), null);
    const second = await observeOnce({ scope: changed, settings: SETTINGS, readers: {}, journal, now: fixture.clock.now });
    assert.deepEqual(second.lastGood, {});
    assert.deepEqual(inspectObservationState(fixture.registry, first.scopeHash)?.completion, first);
    assert.deepEqual(inspectObservationState(fixture.registry, changedHash)?.completion, second);
    assert.notEqual(observationStatePaths(fixture.registry, first.scopeHash).root, observationStatePaths(fixture.registry, changedHash).root);
  });
});

test("observation state hashes privacy-projected payload bytes and refuses secret-bearing metadata before selection", async () => {
  await withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
    const fixture = stateFixture();
    const planted = `ghp_${"A".repeat(36)}`;
    const completion = await observeOnce({
      scope: SCOPE, settings: SETTINGS,
      readers: readerFixture([], fixture.clock, { issues: async () => ({ status: "complete", payload: { count: 1, planted }, completeness: { pagination: "complete", snapshot: "not-atomic" } }) }),
      journal: createObservationJournal({ registry: fixture.registry }), now: fixture.clock.now,
    });
    const reference = completion.lastGood.issues!.payload;
    const payload = readObservationPayload(fixture.registry, completion.scopeHash, reference);
    assert.equal(canonicalJson(payload).includes(planted), false);
    assert.equal(fixtureJsonRecord(canonicalJson(payload))["count"], 1, "privacy projection retains approved nonsecret metadata");
    assert.equal(reference.sha256, sha256(`${canonicalJson(payload)}\n`));
    const empty = stateFixture();
    const trace: string[] = [];
    const before = pinnedPathIdentity(lstatSync(empty.directory, { bigint: true }));
    await assert.rejects(observeOnce({
      scope: { ...SCOPE, principal: planted }, settings: SETTINGS, readers: readerFixture(trace, empty.clock),
      journal: createObservationJournal({ registry: empty.registry }), now: empty.clock.now,
    }), (error: unknown) => error instanceof Error && "code" in error && error.code === "observation_metadata_privacy_refused");
    assert.deepEqual(trace, []);
    assert.deepEqual(readdirSync(empty.directory), []);
    assert.deepEqual(pinnedPathIdentity(lstatSync(empty.directory, { bigint: true })), before);
  });
});

function unitBindingFixture(): ObservationUnitBinding {
  return {
    cadenceMs: SETTINGS.cadenceMs,
    node: { path: "/opt/node/bin/node", sha256: sha256("qualified node") },
    source: { cliPath: "/srv/observer/engine/src/cli.ts", workingDirectory: "/srv/observer/engine", identity: sha256("qualified source binding") },
    configurationIdentity: sha256("qualified observer configuration"),
    temporaryRoot: "/var/private/observer/tmp",
    stateRoot: "/var/private/observer/state",
  };
}

test("observation units render one configured one-shot invocation and retain failure without a raw journal sink", () => {
  const rendered = renderObservationUnits(unitBindingFixture());
  assert.equal(rendered.service.text.split("\n").filter((line) => line.startsWith("ExecStart=")).length, 1);
  assert.ok(rendered.service.text.includes('"harness" "forge" "observe" "--once"'));
  assert.ok(rendered.service.text.includes("Type=oneshot\n"));
  assert.ok(rendered.service.text.includes("StandardOutput=null\nStandardError=null\n"));
  assert.ok(rendered.timer.text.includes(`OnUnitInactiveSec=${SETTINGS.cadenceMs}ms\n`));
  assert.ok(rendered.timer.text.includes(`Unit=${rendered.service.name}\n`));
  assert.equal(/Restart=|ExecStartPre=|ExecStartPost=|EnvironmentFile=|TOKEN|AUTHORIZATION|git pull|git merge/u.test(rendered.service.text), false);
  assert.equal(Object.isFrozen(rendered), true);
  assert.equal(Object.isFrozen(rendered.binding), true);
  const otherCadence = SETTINGS.cadenceMs + 17;
  const changed = renderObservationUnits({ ...unitBindingFixture(), cadenceMs: otherCadence });
  assert.ok(changed.timer.text.includes(`OnUnitInactiveSec=${otherCadence}ms\n`));
  assert.equal(changed.timer.text.includes(`OnUnitInactiveSec=${SETTINGS.cadenceMs}ms\n`), false);
  assert.notEqual(changed.bindingIdentity, rendered.bindingIdentity);
});

test("observation units escape systemd specifiers and expansion without invoking a shell", () => {
  const binding = unitBindingFixture();
  const rendered = renderObservationUnits({
    ...binding,
    node: { path: '/opt/node space/%n/$NODE/"quoted"/node', sha256: sha256("qualified node") },
    source: { cliPath: "/srv/observer/cli$HOME%p.ts", workingDirectory: "/srv/observer/%p/$WORK", identity: sha256("qualified source binding") },
    temporaryRoot: "/var/private/%u/$TMP",
  });
  assert.ok(rendered.service.text.includes('ExecStart="/opt/node space/%%n/$$NODE/\\"quoted\\"/node" "/srv/observer/cli$$HOME%%p.ts"'));
  assert.ok(rendered.service.text.includes('WorkingDirectory="/srv/observer/%%p/$WORK"\n'));
  assert.ok(rendered.service.text.includes('Environment="TMPDIR=/var/private/%%u/$TMP"\n'));
  assert.equal(/\/bin\/(?:ba)?sh|sh -c/u.test(rendered.service.text), false);
});

test("observation units refuse relative noncanonical control and secret-bearing bindings", () => {
  const binding = unitBindingFixture();
  for (const path of ["relative/node", "/opt/../bin/node", "/opt/node\nExecStart=/other", "/opt/node\u0000secret", "/opt/node\u007f"]) {
    assert.throws(() => renderObservationUnits({ ...binding, node: { path, sha256: sha256("qualified node") } }), (error: unknown) => error instanceof ForgeError && error.forgeCode === "forge_request_invalid");
  }
  assert.throws(() => renderObservationUnits({ ...binding, token: "SYNTHETIC_SECRET_SENTINEL" }), (error: unknown) => error instanceof ForgeError && error.forgeCode === "forge_request_invalid");
  assert.throws(() => renderObservationUnits({ ...binding, cadenceMs: 0 }));
  assert.throws(() => renderObservationUnits({ ...binding, cadenceMs: undefined }));
});

test("observation unit drift checks exact runtime source cadence config and retained state identities", () => {
  const binding = unitBindingFixture();
  assert.deepEqual(observationUnitDrift(binding, { ...binding }), []);
  const changed = {
    ...binding,
    cadenceMs: SETTINGS.cadenceMs + 1,
    node: { path: "/opt/other-node/bin/node", sha256: sha256("different node") },
    source: { cliPath: "/srv/other/cli.ts", workingDirectory: "/srv/other", identity: sha256("different source") },
    configurationIdentity: sha256("different config"),
    temporaryRoot: "/var/private/other/tmp",
    stateRoot: "/var/private/other/state",
  };
  assert.deepEqual(observationUnitDrift(binding, changed), ["cadenceMs", "node", "source", "configurationIdentity", "temporaryRoot", "stateRoot"]);
  for (const field of Object.keys(changed) as (keyof ObservationUnitBinding)[]) {
    const oneChange = { ...binding, [field]: changed[field] };
    assert.deepEqual(observationUnitDrift(binding, oneChange), [field], field);
    assert.notEqual(renderObservationUnits(oneChange).bindingIdentity, renderObservationUnits(binding).bindingIdentity, field);
  }
  assert.throws(() => observationUnitDrift(binding, undefined));
});
