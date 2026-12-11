/**
 * One repository-local target-baseline acquisition, under the native file
 * lock. The workspace manager still owns execution and ledger admission.
 * This module discovers one registered attempt; it never judges a gate or
 * imports a peer's history. Immutable receipt storage owns attempt evidence;
 * the existing atomic writer owns the mutable active-attempt pointer.
 *
 * A failed producer, an unfinished attempt whose owner died, and missing
 * identity facts never authorize a replacement run. A cancelled observer
 * drops only its wait. Native children may extend the producer's lock using
 * the existing adoption mechanism.
 */
import { join } from "node:path";

import { z } from "zod";

import { HarnessError, InputError } from "../kernel/errors.ts";
import { canonicalHash, canonicalJson, deepFreeze, SHA256_HEX_REGEX } from "../kernel/integrity.ts";
import { schemaId } from "../kernel/product-identity.ts";
import { atomicWriteFile } from "../filesystem/atomic-write.ts";
import { ensurePrivateStateDirectory } from "../filesystem/private-state.ts";
import { liveFileLockHolder, tryAcquireFileLock, type FileLockHandle } from "../filesystem/file-lock.ts";
import { ensureReceiptAuthority, readContentAddressed, readImmutableEvidence, writeImmutableEvidence, type ReceiptAuthority } from "../filesystem/immutable-receipt.ts";
import { isProcessIdentityLive } from "../process/process-facts.ts";
import type { SupervisedCommand } from "../process/supervised-run.ts";
import { abortableDelay } from "../shared/abort-signals.ts";
import { commandTerminalFacts, supervisedCommandOutcome } from "../shared/run-history.ts";
import { auditEvent } from "../shared/debug/debug-system.ts";
import { repositoryRegistryArea, type RepositoryRegistry } from "./repository-registry.ts";
import { assertWorkspaceId } from "./workspace-contracts.ts";
import { gateKey, type GateKeyDocument } from "./gates/key.ts";

const SCHEMA = schemaId("target-baseline-acquisition", 1);
const DIGEST = z.string().regex(SHA256_HEX_REGEX);
const EXECUTION = z.object({
  controllerTree: z.string().regex(/^[0-9a-f]{40}$/u),
  effectiveConfig: DIGEST,
  expandedCommandPlan: DIGEST,
  runtime: DIGEST,
  environment: DIGEST,
  dependencies: DIGEST,
  localExecutionDomain: DIGEST,
  measurementPolicy: DIGEST,
}).strict();
const ORIGIN = z.object({ workspaceId: z.string().min(1), leaseGeneration: z.number().int().positive(), leaseNonce: z.string().min(1) }).strict();
const NONCE = z.uuid();
const HEAD = z.object({ schemaVersion: z.literal(SCHEMA), key: DIGEST, nonce: NONCE }).strict();
const STARTED = z.object({ schemaVersion: z.literal(SCHEMA), key: DIGEST, gateKey: DIGEST, execution: EXECUTION,
  ledger: z.enum(["engine", "web"]), nonce: NONCE, origin: ORIGIN }).strict();
const TERMINAL = z.discriminatedUnion("kind", [
  z.object({ schemaVersion: z.literal(SCHEMA), key: DIGEST, nonce: NONCE, kind: z.literal("recorded"), settled: z.boolean(), receiptSha256: DIGEST }).strict(),
  z.object({ schemaVersion: z.literal(SCHEMA), key: DIGEST, nonce: NONCE, kind: z.literal("unavailable"), reason: z.literal("producer-failed") }).strict(),
]);

/** All digests come from the actual execution owners. An absent fact cannot join. */
export type TargetBaselineExecution = Readonly<z.output<typeof EXECUTION>>;
export type TargetBaselineOrigin = Readonly<z.output<typeof ORIGIN>>;
export type TargetBaselineIdentity = Readonly<{ gate: GateKeyDocument; ledger: "engine" | "web"; execution: TargetBaselineExecution }>;

export type TargetBaselineAcquisitionResult =
  | Readonly<{ kind: "ineligible"; reason: "execution-identity-unavailable" }>
  | Readonly<{ kind: "unavailable"; key: string; reason: "producer-failed" | "producer-lost" | "prior-unsettled" | "wait-expired" | "registration-missing" }>
  | Readonly<{ kind: "recorded"; key: string; role: "producer" | "observer"; origin: TargetBaselineOrigin; settled: boolean; receiptSha256: string; receipt: unknown }>;

/** The actual runner's outer result; the opaque payload does not certify it. */
export type TargetBaselineProduction = Readonly<{ receipt: unknown; terminal: SupervisedCommand | undefined }>;

export type TargetBaselineAcquisitionProgress = Readonly<{ key: string; role: "producer" | "observer"; state: "started" | "waiting" | "recorded" | "unavailable" }>;

function receiptJson(authority: ReceiptAuthority, path: string): unknown | undefined {
  try { return JSON.parse(readImmutableEvidence(authority, path, "canonical-json").toString("utf8")); }
  catch (error) {
    if (error instanceof HarnessError && ["receipt_file_missing", "receipt_parent_missing"].includes(error.code)) return undefined;
    throw error;
  }
}

/**
 * Execute once or observe its immutable receipt. A receipt is still durable
 * local creation, not admission: the consumer must validate its exact native
 * invocation, row, outer terminal, tree and clean-checkout fences. It must
 * retain every failed/not-judged/unavailable outcome from that receipt.
 */
export async function acquireTargetBaseline(input: Readonly<{
  registry: RepositoryRegistry;
  identity: TargetBaselineIdentity | undefined;
  origin: TargetBaselineOrigin;
  timeoutMs: number;
  pollIntervalMs: number;
  signal?: AbortSignal;
  onProgress?: (event: TargetBaselineAcquisitionProgress) => void;
  produce: (hold: Readonly<{ adopt: FileLockHandle["adopt"] }>) => Promise<TargetBaselineProduction>;
}>): Promise<TargetBaselineAcquisitionResult> {
  input.signal?.throwIfAborted();
  if (input.identity === undefined || !EXECUTION.safeParse(input.identity.execution).success) return { kind: "ineligible", reason: "execution-identity-unavailable" };
  if (!Number.isFinite(input.timeoutMs) || input.timeoutMs < 0 || !Number.isFinite(input.pollIntervalMs) || input.pollIntervalMs <= 0) {
    throw new InputError("baseline acquisition requires finite non-negative wait and positive poll bounds", "baseline_acquisition_bound_invalid");
  }
  assertWorkspaceId(input.origin.workspaceId);
  const origin = ORIGIN.parse(input.origin);
  const identity = { ...input.identity, execution: EXECUTION.parse(input.identity.execution) };
  const k = gateKey(identity.gate);
  const key = canonicalHash({ schemaVersion: SCHEMA, gateKey: k, ledger: identity.ledger, execution: identity.execution });
  const directory = ensurePrivateStateDirectory(repositoryRegistryArea(input.registry, "workspaces"));
  const authority = ensureReceiptAuthority(directory, "target-baseline-acquisitions-v1");
  const headPath = `${key}/active.json`;
  const startedPath = (nonce: string): string => `${key}/attempts/${nonce}/started.json`;
  const terminalPath = (nonce: string): string => `${key}/attempts/${nonce}/terminal.json`;
  const lockPath = join(repositoryRegistryArea(input.registry, "locks"), `target-baseline.${key}.lock`);
  const stateLockPath = join(repositoryRegistryArea(input.registry, "locks"), `target-baseline-state.${key}.lock`);
  const expires = Date.now() + input.timeoutMs;
  const progress = (role: TargetBaselineAcquisitionProgress["role"], state: TargetBaselineAcquisitionProgress["state"]): void => {
    auditEvent("target-baseline-acquisition", { key, role, state });
    input.onProgress?.({ key, role, state });
  };
  const write = (relative: string, value: unknown): void => {
    writeImmutableEvidence(authority, { mode: "exclusive-path", path: relative, bytes: Buffer.from(`${canonicalJson(value)}\n`), contentKind: "canonical-json" });
  };
  // Only registry publication/observation holds this short lock. The native
  // command executes outside it, under its separate per-key execution hold.
  const state = async <T>(operation: () => T, finalizing = false): Promise<T> => {
    // A producer seals the observed ending after its runner has cleaned up,
    // then reports caller cancellation. An observer may cancel every wait.
    const signal = finalizing ? undefined : input.signal;
    for (;;) {
      signal?.throwIfAborted();
      const attempt = tryAcquireFileLock(stateLockPath, { holder: `target-baseline-state:${origin.workspaceId}` });
      if (attempt.state === "taken") {
        try { signal?.throwIfAborted(); return operation(); }
        finally { attempt.handle.release(); }
      }
      if (Date.now() >= expires) throw new HarnessError("baseline registration is busy", "baseline_acquisition_state_busy", true);
      await abortableDelay(Math.min(input.pollIntervalMs, Math.max(0, expires - Date.now())), signal);
    }
  };
  const unavailable = (reason: Extract<TargetBaselineAcquisitionResult, { kind: "unavailable" }>["reason"]): TargetBaselineAcquisitionResult => ({ kind: "unavailable", key, reason });
  const readHead = (): z.output<typeof HEAD> | undefined => {
    const value = receiptJson(authority, headPath);
    if (value === undefined) return undefined;
    const head = HEAD.parse(value);
    if (head.key !== key) throw new HarnessError("baseline pointer names another execution", "baseline_acquisition_identity_mismatch");
    return head;
  };
  const readStarted = (nonce: string): z.output<typeof STARTED> => {
    const started = STARTED.parse(receiptJson(authority, startedPath(nonce)));
    assertWorkspaceId(started.origin.workspaceId);
    if (started.key !== key || started.gateKey !== k || started.ledger !== identity.ledger || started.nonce !== nonce
      || canonicalHash(started.execution) !== canonicalHash(identity.execution)) {
      throw new HarnessError("baseline registration does not match this execution", "baseline_acquisition_identity_mismatch");
    }
    return started;
  };
  const readTerminal = (nonce: string): z.output<typeof TERMINAL> | undefined => {
    const value = receiptJson(authority, terminalPath(nonce));
    if (value === undefined) return undefined;
    const terminal = TERMINAL.parse(value);
    if (terminal.key !== key || terminal.nonce !== nonce) throw new HarnessError("baseline terminal names another attempt", "baseline_acquisition_terminal_mismatch");
    return terminal;
  };
  const recorded = (role: "producer" | "observer", started: z.output<typeof STARTED>, terminal: Extract<z.output<typeof TERMINAL>, { kind: "recorded" }>): TargetBaselineAcquisitionResult => {
    const bytes = readContentAddressed(authority, { namespace: "receipts", extension: ".json", sha256: terminal.receiptSha256 });
    if (bytes === undefined) throw new HarnessError("registered baseline receipt is absent", "baseline_acquisition_receipt_missing");
    return deepFreeze({ kind: "recorded", key, role, origin: started.origin, settled: terminal.settled,
      receiptSha256: terminal.receiptSha256, receipt: JSON.parse(bytes.toString("utf8")) });
  };
  const wait = async (): Promise<TargetBaselineAcquisitionResult | undefined> => {
    if (Date.now() >= expires) return unavailable("wait-expired");
    await abortableDelay(Math.min(input.pollIntervalMs, Math.max(0, expires - Date.now())), input.signal);
    return undefined;
  };
  let waiting = false;
  for (;;) {
    input.signal?.throwIfAborted();
    const observed = await state(() => {
      const head = readHead();
      const holder = liveFileLockHolder(lockPath);
      return { head, holder, terminal: head === undefined || holder?.nonce === head.nonce ? undefined : readTerminal(head.nonce) };
    });
    input.signal?.throwIfAborted();
    if (observed.head !== undefined && observed.holder?.nonce === observed.head.nonce) {
      // Enrollment binds this observer to this live attempt. Later requests
      // may replace active.json after completion without changing its receipt.
      const nonce = observed.head.nonce;
      progress("observer", "waiting");
      for (;;) {
        input.signal?.throwIfAborted();
        const result = await state(() => {
          if (liveFileLockHolder(lockPath)?.nonce === nonce) return undefined;
          // Publication and native hold release have finished. Never read an
          // exclusive receipt in its transient two-link publication window.
          const started = readStarted(nonce);
          const terminal = readTerminal(nonce);
          if (terminal === undefined) return unavailable("producer-lost");
          if (terminal.kind === "unavailable") return unavailable(terminal.reason);
          return recorded("observer", started, terminal);
        });
        if (result !== undefined) { input.signal?.throwIfAborted(); progress("observer", result.kind === "recorded" ? "recorded" : "unavailable"); return result; }
        const expired = await wait();
        if (expired !== undefined) return expired;
      }
    }
    if (observed.head !== undefined && observed.terminal === undefined) return unavailable("producer-lost");
    if (observed.terminal?.kind === "unavailable" || observed.terminal?.kind === "recorded" && !observed.terminal.settled) return unavailable("prior-unsettled");
    if (observed.holder !== null) {
      if (!waiting) { progress("observer", "waiting"); waiting = true; }
      const expired = await wait();
      if (expired !== undefined) return expired;
      continue;
    }
    const attempt = tryAcquireFileLock(lockPath, { holder: `target-baseline:${origin.workspaceId}` });
    if (attempt.state !== "taken") { const expired = await wait(); if (expired !== undefined) return expired; continue; }
    try {
      const registered = await state(() => {
        const previous = readHead();
        if (previous !== undefined) {
          const terminal = readTerminal(previous.nonce);
          if (terminal === undefined) return unavailable("producer-lost");
          if (terminal.kind === "unavailable" || !terminal.settled) return unavailable("prior-unsettled");
        }
        const started = STARTED.parse({ schemaVersion: SCHEMA, key, gateKey: k, execution: identity.execution, ledger: identity.ledger, nonce: attempt.handle.nonce, origin });
        write(startedPath(started.nonce), started);
        const written = atomicWriteFile(join(authority.absoluteRoot, headPath), `${canonicalJson({ schemaVersion: SCHEMA, key, nonce: started.nonce })}\n`, { durable: true });
        if (!written.success) throw written.error ?? new HarnessError("baseline pointer write failed", "baseline_acquisition_pointer_failed");
        return started;
      });
      if ("kind" in registered) return registered;
      progress("producer", "started");
      let produced: TargetBaselineProduction;
      try { input.signal?.throwIfAborted(); produced = await input.produce({ adopt: attempt.handle.adopt }); }
      catch {
        await state(() => {
          if (liveFileLockHolder(lockPath)?.nonce !== attempt.handle.nonce) throw new HarnessError("baseline producer lost its hold", "baseline_acquisition_authority_lost");
          write(terminalPath(registered.nonce), { schemaVersion: SCHEMA, key, nonce: registered.nonce, kind: "unavailable", reason: "producer-failed" });
        }, true);
        progress("producer", "unavailable");
        input.signal?.throwIfAborted();
        return unavailable("producer-failed");
      }
      const result = await state(() => {
        const holder = liveFileLockHolder(lockPath);
        if (holder?.nonce !== attempt.handle.nonce) throw new HarnessError("baseline producer lost its hold", "baseline_acquisition_authority_lost");
        const settled = supervisedCommandOutcome(produced.terminal, "target baseline outer command").kind === "pass"
          && !holder.adopted.some(isProcessIdentityLive);
        const bytes = Buffer.from(`${canonicalJson({ result: produced.receipt, terminal: produced.terminal === undefined ? null : commandTerminalFacts(produced.terminal) })}\n`);
        const kept = writeImmutableEvidence(authority, { mode: "content-addressed", namespace: "receipts", extension: ".json", bytes, contentKind: "canonical-json" });
        const terminal = { schemaVersion: SCHEMA, key, nonce: registered.nonce, kind: "recorded" as const, settled, receiptSha256: kept.sha256 };
        write(terminalPath(registered.nonce), terminal);
        return recorded("producer", registered, terminal);
      }, true);
      progress("producer", "recorded");
      input.signal?.throwIfAborted();
      return result;
    } finally { attempt.handle.release(); }
  }
}
