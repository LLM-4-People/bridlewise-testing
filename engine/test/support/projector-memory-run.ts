/** Parent-side facts for the existing projector fixture; admission and cleanup remain their canonical owners'. */
import assert from "node:assert/strict";
import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { pathToFileURL } from "node:url";
import { getSystemErrorMap } from "node:util";

import { ensureTestProcessSupervisor } from "../../guardian/build.ts";
import { atomicWriteFile } from "../../src/filesystem/atomic-write.ts";
import { createOwnedTemporaryDirectory, removeOwnedTemporaryDirectory } from "../../src/filesystem/private-state.ts";
import { loadPinnedConfigSnapshot } from "../../src/kernel/config.ts";
import { HarnessError } from "../../src/kernel/errors.ts";
import { sha256 } from "../../src/kernel/integrity.ts";
import { ROOT_POLICY } from "../../src/kernel/root-policy.ts";
import { guarded } from "../../src/process/fault-policy.ts";
import { CLOCK_TICK_MS, openOwnedCgroupObservation, ownedChild, ownCgroupPath, processCgroupPath, processIdentity, type CgroupFileObservation, type OwnedCgroupObservation, type OwnedProcess, type ProcessIdentity } from "../../src/process/process-facts.ts";
import { admittedRuns, borrowInstrumentLock, instrumentLockPath } from "../../src/process/instrument-lock.ts";
import { runBoundedTestProcess, superviseCommand, type SupervisedCommand } from "../../src/process/supervised-run.ts";
import { configuredSubprocessBounds } from "../../src/workflow/workflow-config.ts";

const INTERFACES = ["memory.current", "memory.max", "memory.peak", "memory.events", "memory.events.local", "memory.oom.group", "memory.stat", "memory.swap.current", "memory.swap.max", "cpu.weight", "cpu.max", "cpu.stat", "cgroup.events"] as const;
const CONTROL_PHASES = Object.freeze({ admitted: "control-admitted", released: "control-released" });
const FIXTURE_PHASES = new Set(["started", "before-admission", "probed", "before-allocation", "after-allocation", ...Object.values(CONTROL_PHASES)]);
type ProjectedPhase = Readonly<{ phase: string; unknownPhase: Readonly<{ sha256: string; bytes: number }> | null }>;
function projectPhase(phase: string): ProjectedPhase {
  return FIXTURE_PHASES.has(phase) ? { phase, unknownPhase: null } : { phase: "unknown", unknownPhase: { sha256: sha256(phase), bytes: Buffer.byteLength(phase) } };
}
const SYSTEM_ERROR_CODES = new Set([...getSystemErrorMap().values()].map(([code]) => code));
/** Only the runtime's native-code vocabulary may enter the new observation surface. */
function codeOf(error: unknown): string {
  if (error === null || (typeof error !== "object" && typeof error !== "function")) return "unknown";
  try {
    const code: unknown = Object.getOwnPropertyDescriptor(error, "code")?.value;
    return typeof code === "string" && SYSTEM_ERROR_CODES.has(code) ? code : "unknown";
  } catch { return "unknown"; }
}
function assertPrivateEvidenceDirectory(path: string): void {
  const directory = lstatSync(path);
  if (!directory.isDirectory() || directory.isSymbolicLink() || directory.uid !== process.getuid?.() || (directory.mode & 0o077) !== 0) {
    throw new HarnessError("projector evidence requires this user's private directory", "projector_memory_evidence_directory_refused");
  }
  const realPath = realpathSync(path);
  if (realPath === "/tmp" || realPath.startsWith("/tmp/")) throw new HarnessError("projector evidence cannot use the system temporary subtree", "projector_memory_evidence_directory_refused");
}
function requireNormalParentAdmission(engineRoot: string): void {
  const instrumentLock = loadPinnedConfigSnapshot().document.testExecution?.instrumentLock;
  assert.ok(instrumentLock);
  assert.equal(borrowInstrumentLock(instrumentLockPath(instrumentLock, engineRoot), "projector memory parent observation")?.owns, false, "normal admitted outer owner required");
}
function writePrivateEvidence(path: string, content: string | Uint8Array): void {
  if ((typeof content === "string" ? Buffer.byteLength(content) : content.byteLength) > ROOT_POLICY.receipts.immutableExecution.maximumBytes) {
    throw new HarnessError("projector evidence exceeded its output bound", "projector_memory_evidence_output_exceeded");
  }
  const result = atomicWriteFile(path, content, { durable: true, exclusive: true, createParentDirectories: false, requiredMode: ROOT_POLICY.filesystemInfrastructure.privateState.fileMode });
  if (!result.success) throw result.error ?? new HarnessError("projector evidence could not be persisted", "projector_memory_evidence_write_failed");
}
type ObservationFailure = Readonly<{ operation: string; code: string }>;
type GroupSnapshot = Readonly<{
  scope: string;
  ancestorDepth: number;
  sourceProcessIdentity: ProcessIdentity;
  directoryIdentity: Readonly<{ device: string; inode: string }>;
  files: Readonly<Record<string, CgroupFileObservation>>;
  /** Earlier readable values stay distinct from the current unavailable result. */
  lastAvailableFiles: Readonly<Record<string, CgroupFileObservation>>;
}>;
export type ProjectorMemorySnapshot = Readonly<{
  reason: "announcement" | "phase" | "clock" | "post-exit";
  phase: string | null;
  unknownPhase: ProjectedPhase["unknownPhase"];
  observedAtMs: number;
  announcedCommand: ProcessIdentity | null;
  currentScope: string | null;
  groups: readonly GroupSnapshot[];
  failures: readonly ObservationFailure[];
}>;
export type ProjectorMemoryParentObservation = Readonly<{
  schema: string;
  announcedCommand: ProcessIdentity | null;
  pageBytes: number | null;
  sampleCount: number;
  lastLive: ProjectorMemorySnapshot | null;
  postExit: ProjectorMemorySnapshot | null;
  failures: readonly (ObservationFailure & Readonly<{ count: number }>)[];
  outputExceeded: boolean;
  observerExceeded: boolean;
  native: Readonly<{ status: number | null; signal: NodeJS.Signals | null; errorCode: string | null; ending: SupervisedCommand["ending"] | "unstarted"; outputComplete: boolean; noOwnedChildren: boolean | null }>;
  evidence: Readonly<{ file: string; persisted: boolean; code: string | null }>;
}>;
export type ProjectorMemoryRun = Readonly<{
  status: number | null;
  signal: NodeJS.Signals | null;
  error: Error | undefined;
  stdout: string;
  stderr: string;
  parentObservation: ProjectorMemoryParentObservation;
}>;

/** Same H, script, cwd and environment; no new admission, cap, projection result or OOM interpretation. */
export async function runProjectorMemoryCase(options: Readonly<{
  engineRoot: string;
  script: string;
  evidenceDirectory: string;
  /** A synchronous fixture handshake after its actual kernel snapshot is recorded. Returned thenables are refused. */
  onPhaseObservation?: (phase: string, observation: ProjectorMemorySnapshot) => void;
}>): Promise<ProjectorMemoryRun> {
  const { engineRoot, script, evidenceDirectory, onPhaseObservation: phaseCallback } = options;
  requireNormalParentAdmission(engineRoot);
  assertPrivateEvidenceDirectory(evidenceDirectory);
  const bounds = configuredSubprocessBounds();
  const maximumBytes = ROOT_POLICY.receipts.immutableExecution.maximumBytes;
  const outputLimit = Math.min(bounds.outputBytes, maximumBytes);
  const stop = new AbortController();
  const failures = new Map<string, ObservationFailure & { count: number }>();
  const failed = (operation: string, code: string): void => {
    const key = `${operation}:${code}`;
    const prior = failures.get(key);
    failures.set(key, { operation, code, count: (prior?.count ?? 0) + 1 });
  };
  let announcedCommand: ProcessIdentity | null = null;
  let owned: OwnedProcess | undefined;
  let pageBytes: number | null = null;
  let sampleCount = 0;
  let lastPhase: string | null = null;
  let lastUnknownPhase: ProjectedPhase["unknownPhase"] = null;
  let lastLive: ProjectorMemorySnapshot | null = null;
  let postExit: ProjectorMemorySnapshot | null = null;
  const groups = new Map<string, { handle: OwnedCgroupObservation; lastAvailable: Record<string, CgroupFileObservation> }>();
  let groupMetadataBytes = 0;
  let observerExceeded = false;
  let acquiredScope: string | null = null;
  const pendingCallbacks = new Set<Promise<void>>();
  const pendingPhases: ProjectedPhase[] = [];
  let pendingPhaseBytes = 0;

  const sample = (reason: ProjectorMemorySnapshot["reason"]): ProjectorMemorySnapshot => {
    const sampleFailures: ObservationFailure[] = [];
    const note = (operation: string, error: unknown): void => {
      const failure = { operation, code: codeOf(error) };
      sampleFailures.push(failure);
      failed(failure.operation, failure.code);
    };
    let currentScope: string | null = null;
    if (owned !== undefined && reason !== "post-exit" && !observerExceeded) {
      try {
        currentScope = processCgroupPath(owned) ?? null;
        // A normal exit may precede the supervisor's pipe close. Absence is a fact, not an inferred failure/cause.
        if (currentScope !== null && currentScope !== acquiredScope) {
          for (let depth = 0; depth <= currentScope.split("/").filter(Boolean).length; depth += 1) {
            const handle = openOwnedCgroupObservation(owned, depth);
            const key = `${handle.scope}:${handle.directoryIdentity.device}:${handle.directoryIdentity.inode}`;
            if (groups.has(key)) { handle.close(); continue; }
            const bytes = Buffer.byteLength(JSON.stringify({ scope: handle.scope, ancestorDepth: depth, directoryIdentity: handle.directoryIdentity }));
            if (groupMetadataBytes + bytes > maximumBytes) {
              handle.close(); observerExceeded = true; failed("observation", "output_exceeded"); stop.abort(); break;
            }
            groupMetadataBytes += bytes;
            groups.set(key, { handle, lastAvailable: {} });
          }
          if (!observerExceeded) acquiredScope = currentScope;
        }
      } catch (error) { note("acquire-scope", error); }
    }
    const observed: GroupSnapshot[] = [];
    let bytes = 0;
    if (pageBytes !== null) for (const group of groups.values()) {
      const files: Record<string, CgroupFileObservation> = {};
      for (const name of INTERFACES) {
        let value: CgroupFileObservation;
        try { value = group.handle.readFile(name, pageBytes); }
        catch (error) { note(`read-${name}`, error); value = { status: "unavailable", code: codeOf(error) }; }
        files[name] = value;
        if (value.status === "ok") group.lastAvailable[name] = value;
      }
      const snapshot = {
        scope: group.handle.scope, ancestorDepth: group.handle.ancestorDepth,
        sourceProcessIdentity: group.handle.sourceProcessIdentity, directoryIdentity: group.handle.directoryIdentity,
        files, lastAvailableFiles: { ...group.lastAvailable },
      };
      bytes += Buffer.byteLength(JSON.stringify(snapshot));
      if (bytes > maximumBytes) { observerExceeded = true; failed("observation", "output_exceeded"); stop.abort(); break; }
      observed.push(snapshot);
    }
    sampleCount += 1;
    const snapshot: ProjectorMemorySnapshot = { reason, phase: lastPhase, unknownPhase: lastUnknownPhase, observedAtMs: Date.now(), announcedCommand, currentScope, groups: observed, failures: sampleFailures };
    if (reason === "post-exit") postExit = snapshot;
    else lastLive = snapshot;
    return snapshot;
  };

  const observePhase = (projected: ProjectedPhase): void => {
    const phase = projected.phase;
    lastPhase = phase;
    lastUnknownPhase = projected.unknownPhase;
    const snapshot = sample("phase");
    if (phaseCallback === undefined) return;
    try {
      const returned: unknown = phaseCallback(phase, snapshot);
      if (returned !== null && (typeof returned === "object" || typeof returned === "function") && "then" in returned) {
        failed("phase-callback", "async_callback_refused"); stop.abort();
        // Refusal still owns the rejection. A never-settled callback remains explicitly unknown, never awaited without a bound.
        let completion: Promise<void>;
        completion = Promise.resolve(returned).then(
          guarded("test.projector-memory.callback-complete", () => { pendingCallbacks.delete(completion); }),
          guarded("test.projector-memory.callback-rejection", (error: unknown) => { failed("phase-callback-rejection", codeOf(error)); stop.abort(); pendingCallbacks.delete(completion); }),
        );
        pendingCallbacks.add(completion);
      }
    } catch (error) { failed("phase-callback", codeOf(error)); stop.abort(); }
  };
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let outputBytes = 0;
  let outputExceeded = false;
  let pendingLine = "";
  const decoder = new StringDecoder("utf8");
  const capture = (target: Buffer[], chunk: Buffer): boolean => {
    const available = outputLimit - outputBytes;
    if (available > 0) { const kept = chunk.subarray(0, available); target.push(Buffer.from(kept)); outputBytes += kept.length; }
    if (chunk.length <= available) return true;
    outputExceeded = true; failed("native-output", "output_exceeded"); stop.abort(); return false;
  };
  let native: SupervisedCommand | undefined;
  let error: Error | undefined;
  let watch: NodeJS.Timeout | undefined;
  const evidenceFile = join(evidenceDirectory, "projector-memory-parent.json");
  let persisted = false;
  let persistenceCode: string | null = null;
  try {
    const supervisor = ensureTestProcessSupervisor();
    try {
      const measured = runBoundedTestProcess(supervisor, "getconf", ["PAGESIZE"], { timeoutMs: bounds.hangBackstopMs, killGraceMs: bounds.killGraceMs, cwd: engineRoot, env: process.env });
      const value = Number(measured.stdout.trim());
      if (measured.status === 0 && measured.error === undefined && /^[1-9]\d*$/u.test(measured.stdout.trim()) && Number.isSafeInteger(value) && value <= maximumBytes) pageBytes = value;
      else failed("page-size", "unavailable");
    } catch (cause) { failed("page-size", codeOf(cause)); }
    native = await superviseCommand({
      supervisor, command: process.execPath, args: ["--experimental-strip-types", script],
      cwd: engineRoot, env: process.env, hardCeilingMs: bounds.hangBackstopMs, killGraceMs: bounds.killGraceMs,
      stop: stop.signal,
      onAnnouncement: (identity): void => {
        announcedCommand = identity;
        try {
          const fresh = ownedChild(identity);
          if (fresh.pid !== identity.pid || fresh.startTime !== identity.startTime) throw new HarnessError("the native command identity changed", "projector_memory_identity_changed");
          owned = fresh;
          sample("announcement");
          watch = setInterval(guarded("test.projector-memory.observation", () => { sample("clock"); }), CLOCK_TICK_MS);
          watch.unref();
          // fd3 announcement and stderr are separate pipes: readiness may be received first.
          for (const phase of pendingPhases.splice(0)) observePhase(phase);
          pendingPhaseBytes = 0;
        } catch (cause) { failed("native-announcement", codeOf(cause)); }
      },
      onStdout: (chunk): void => { capture(stdout, chunk); },
      onStderr: (chunk): void => {
        if (!capture(stderr, chunk)) return;
        pendingLine += decoder.write(chunk);
        if (Buffer.byteLength(pendingLine) > maximumBytes) { failed("phase-line", "output_exceeded"); pendingLine = ""; stop.abort(); return; }
        const lines = pendingLine.split("\n");
        pendingLine = lines.pop() ?? "";
        for (const line of lines) {
          let value: unknown;
          try { value = JSON.parse(line); } catch { continue; }
          const phase = (value as { phase?: unknown } | null)?.phase;
          if (typeof phase !== "string") continue;
          const projected = projectPhase(phase);
          if (owned !== undefined) observePhase(projected);
          else {
            pendingPhaseBytes += Buffer.byteLength(JSON.stringify(projected));
            if (pendingPhaseBytes > maximumBytes) { failed("pending-phase", "output_exceeded"); stop.abort(); break; }
            pendingPhases.push(projected);
          }
        }
      },
    });
    if (native.supervision?.timedOut === true || native.supervision?.interrupted === true) error = new HarnessError("The nested test exceeded its execution boundary", "test_process_boundary_exceeded");
  } catch (cause) {
    error = cause instanceof Error ? cause : new HarnessError("the native projector command did not start", "projector_memory_native_unstarted");
  } finally {
    if (watch !== undefined) clearInterval(watch);
    sample("post-exit");
  }
  const nativeFacts: ProjectorMemoryParentObservation["native"] = {
    status: native?.status ?? null, signal: native?.signal ?? null, ending: native?.ending ?? "unstarted",
    errorCode: error === undefined ? null : codeOf(error),
    outputComplete: native?.outputComplete ?? false, noOwnedChildren: native?.supervision?.noOwnedChildren ?? null,
  };
  if (pendingCallbacks.size > 0) failed("phase-callback", "pending_at_native_exit");
  if (pendingPhases.length > 0) failed("pending-phase", "native_identity_unavailable");
  let parentObservation: ProjectorMemoryParentObservation = {
    schema: "projector-memory-parent/v1", announcedCommand, pageBytes, sampleCount, lastLive, postExit,
    failures: [...failures.values()], outputExceeded, observerExceeded, native: nativeFacts,
    evidence: { file: evidenceFile, persisted, code: persistenceCode },
  };
  try {
    writePrivateEvidence(join(evidenceDirectory, "projector-memory.stdout"), Buffer.concat(stdout));
    writePrivateEvidence(join(evidenceDirectory, "projector-memory.stderr"), Buffer.concat(stderr));
    let content = JSON.stringify({ ...parentObservation, evidence: { file: evidenceFile } }) + "\n";
    if (Buffer.byteLength(content) > maximumBytes) {
      failed("evidence", "output_exceeded");
      parentObservation = { ...parentObservation, lastLive: null, postExit: null, observerExceeded: true, failures: [...failures.values()] };
      content = JSON.stringify({ ...parentObservation, evidence: { file: evidenceFile } }) + "\n";
    }
    writePrivateEvidence(evidenceFile, content);
    persisted = true;
  } catch (cause) { persistenceCode = codeOf(cause); failed("evidence-write", persistenceCode); }
  finally {
    for (const group of groups.values()) {
      try { group.handle.close(); } catch (cause) { failed("close-observation", codeOf(cause)); }
    }
  }
  parentObservation = { ...parentObservation, failures: [...failures.values()], evidence: { file: evidenceFile, persisted, code: persistenceCode } };
  return {
    status: native?.status !== undefined && native.status !== null && native.status >= 0 ? native.status : null,
    signal: native?.signal ?? null, error,
    stdout: Buffer.concat(stdout).toString("utf8"), stderr: Buffer.concat(stderr).toString("utf8"), parentObservation,
  };
}

/** One non-OOM fixture, shared by the tracked regression and private qualification. */
export async function runProjectorMemoryObservationControl(options: Readonly<{
  engineRoot: string;
  evidenceDirectory: string;
}>): Promise<ProjectorMemoryRun> {
  const { engineRoot, evidenceDirectory } = options;
  requireNormalParentAdmission(engineRoot);
  assertPrivateEvidenceDirectory(evidenceDirectory);
  // These drive the observer's private projections before any child or private output exists.
  const knownCode = SYSTEM_ERROR_CODES.values().next().value;
  assert.ok(knownCode !== undefined, "runtime native-code vocabulary must be nonempty");
  const syntheticUnknown = "SYNTHETIC_PRIVATE_VALUE";
  assert.equal(SYSTEM_ERROR_CODES.has(syntheticUnknown), false);
  assert.equal(codeOf({ code: knownCode }), knownCode);
  assert.equal(codeOf({ code: syntheticUnknown }), "unknown", "unknown codes must not become observation text");
  assert.deepEqual(projectPhase(CONTROL_PHASES.admitted), { phase: CONTROL_PHASES.admitted, unknownPhase: null });
  assert.deepEqual(projectPhase(syntheticUnknown), { phase: "unknown", unknownPhase: { sha256: sha256(syntheticUnknown), bytes: Buffer.byteLength(syntheticUnknown) } });
  const bounds = configuredSubprocessBounds();
  const persist = (name: string, value: unknown): void => writePrivateEvidence(join(evidenceDirectory, name), JSON.stringify(value, null, 2) + "\n");
  const scratch = createOwnedTemporaryDirectory(evidenceDirectory, "projector-shared-helper-benign-");
  const script = join(scratch, "short-child.mjs");
  const lockPath = join(scratch, "instrument.lock");
  const phases = CONTROL_PHASES;
  const ackBytes = "CONTINUE\n";
  const ackPaths = Object.freeze({ [phases.admitted]: join(scratch, "admitted.ack"), [phases.released]: join(scratch, "released.ack") });
  const imported = (relative: string): string => JSON.stringify(pathToFileURL(join(engineRoot, relative)).href);
  const childSource = [
    `import { constants, openSync, fstatSync, readFileSync, closeSync } from "node:fs";`,
    `const { admitInstrumentRun } = await import(${imported("src/process/instrument-lock.ts")});`,
    `const { configuredSubprocessBounds } = await import(${imported("src/workflow/workflow-config.ts")});`,
    `const { CLOCK_TICK_MS } = await import(${imported("src/process/process-facts.ts")});`,
    `const phases = ${JSON.stringify(phases)}; const acknowledgments = ${JSON.stringify(ackPaths)}; const expected = ${JSON.stringify(ackBytes)};`,
    `const waiting = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));`,
    `const wait = (phase) => {`,
    `  process.stderr.write(JSON.stringify({ phase }) + "\\n");`,
    `  const until = performance.now() + ${JSON.stringify(bounds.stallMs)};`,
    `  while (performance.now() < until) {`,
    `    let descriptor;`,
    `    try {`,
    `      descriptor = openSync(acknowledgments[phase], constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);`,
    `      const file = fstatSync(descriptor);`,
    `      if (!file.isFile() || file.uid !== process.getuid() || (file.mode & 0o777) !== 0o600 || file.size !== Buffer.byteLength(expected)) throw new Error("invalid private acknowledgment");`,
    `      if (readFileSync(descriptor, "utf8") !== expected) throw new Error("mismatched private acknowledgment");`,
    `      return;`,
    `    } catch (error) { if (error?.code !== "ENOENT") throw error; }`,
    `    finally { if (descriptor !== undefined) closeSync(descriptor); }`,
    `    Atomics.wait(waiting, 0, 0, CLOCK_TICK_MS);`,
    `  }`,
    `  throw new Error("private acknowledgment deadline");`,
    `};`,
    `const hold = admitInstrumentRun(${JSON.stringify(lockPath)}, "projector benign owned child", { memoryMaxPercent: 1, cpuWeight: 100 }, configuredSubprocessBounds());`,
    `try { wait(phases.admitted); } catch (error) { hold.release(error); throw error; }`,
    `hold.release();`,
    `wait(phases.released);`,
    `process.stdout.write("CONTROL-NATURAL-ZERO\\n");`,
  ].join("\n");
  const seen = new Map<string, ProjectorMemorySnapshot>();
  const before = { parent: processIdentity(), normalParentScope: ownCgroupPath(), declaredChildCaps: { memoryMaxPercent: 1, cpuWeight: 100, swap: 0 }, intentionalOom: false, allocatorLaunched: false, original3xCaseRun: false };
  const value = (group: GroupSnapshot, name: string): string => {
    const observed = group.files[name];
    assert.ok(observed !== undefined && observed.status === "ok", `${name} must be observed before acknowledgment`);
    return observed.value;
  };
  const ownGroup = (snapshot: ProjectorMemorySnapshot): GroupSnapshot => {
    const group = snapshot.groups.find((entry) => entry.ancestorDepth === 0 && entry.scope === snapshot.currentScope);
    assert.ok(group, "live native-owned child group is observed");
    return group;
  };
  let result: ProjectorMemoryRun | undefined;
  let cleaned = false;
  try {
    assert.ok(before.normalParentScope, "normal parent kernel scope must be observed");
    writePrivateEvidence(script, childSource);
    persist("before.json", before);
    result = await runProjectorMemoryCase({
      engineRoot, script, evidenceDirectory,
      onPhaseObservation: (phase, snapshot): void => {
        if (phase !== phases.admitted && phase !== phases.released) return;
        assert.equal(seen.has(phase), false, "one acknowledgment per deliberate phase");
        assert.equal(snapshot.reason, "phase");
        assert.equal(snapshot.phase, phase);
        assert.ok(snapshot.announcedCommand !== null && snapshot.announcedCommand.startTime !== null);
        const own = ownGroup(snapshot);
        assert.deepEqual(own.sourceProcessIdentity, snapshot.announcedCommand);
        assert.notEqual(own.scope, before.normalParentScope, "parent is outside the original child cap");
        value(own, "memory.current");
        value(own, "memory.events");
        value(own, "memory.events.local");
        const maximum = value(own, "memory.max");
        assert.match(maximum, /^[1-9]\d*$/u);
        assert.ok(Number.isSafeInteger(Number(maximum)));
        assert.equal(value(own, "memory.swap.max"), "0");
        assert.equal(value(own, "cpu.weight"), "100");
        assert.match(value(own, "cgroup.events"), /^populated 1$/mu);
        if (phase === phases.released) assert.deepEqual(admittedRuns(lockPath), [], "record released while physical child stays alive");
        seen.set(phase, snapshot);
        persist(`${phase}.json`, snapshot);
        writePrivateEvidence(ackPaths[phase]!, ackBytes);
      },
    });
    // This receipt exists before assertions or cleanup, including the restored-mutation negative arm.
    persist("native-and-postexit-before-judgment.json", { status: result.status, signal: result.signal, parentObservation: result.parentObservation, phaseAcknowledgments: [...seen.keys()] });
    assert.equal(result.status, 0);
    assert.equal(result.signal, null);
    assert.equal(result.error, undefined);
    assert.equal(result.stdout, "CONTROL-NATURAL-ZERO\n");
    assert.deepEqual([...seen.keys()], Object.values(phases));
    assert.equal(result.parentObservation.native.noOwnedChildren, true);
    assert.equal(result.parentObservation.native.outputComplete, true);
    assert.equal(result.parentObservation.outputExceeded, false);
    assert.equal(result.parentObservation.observerExceeded, false);
    assert.equal(result.parentObservation.failures.length, 0);
    assert.equal(result.parentObservation.evidence.persisted, true);
    assert.ok(result.parentObservation.postExit, "post-termination kernel observation must be recorded");
    assert.deepEqual(admittedRuns(lockPath), []);
    const first = ownGroup(seen.get(phases.admitted)!);
    const second = ownGroup(seen.get(phases.released)!);
    assert.equal(first.scope, second.scope, "release leaves the child in its scope");
    assert.deepEqual(first.directoryIdentity, second.directoryIdentity);
    assert.equal(value(first, "memory.max"), value(second, "memory.max"));
    removeOwnedTemporaryDirectory(scratch);
    cleaned = true;
    persist("result.json", { outcome: "SAME_SHARED_HELPER_NONOOM_LIFETIME_AND_CLEANUP_QUALIFIED", native: result.parentObservation.native, phaseAcknowledgments: [...seen.keys()], postExit: result.parentObservation.postExit, childScratchRemoved: true, noOwnedChildren: true, customRegistryEmpty: true, historicalChargeEquivalence: "NOT_TESTED", oldSigkillCause: "UNCLASSIFIED", retainedCountersAfterCollection: "AS_OBSERVED; unavailable is not zero", original3xCaseRun: false, intentionalOom: false, combinedParentChildAggregateClaim: false });
    return result;
  } catch (cause) {
    const name = cause instanceof Error ? cause.name : typeof cause;
    const message = cause instanceof Error ? cause.message : String(cause);
    persist("failure.json", { nameSha256: sha256(name), messageSha256: sha256(message), messageBytes: Buffer.byteLength(message), native: result?.parentObservation.native ?? null, parentObservation: result?.parentObservation ?? null, phaseAcknowledgments: [...seen.keys()], scratchRemoved: cleaned, original3xCaseRun: false, intentionalOom: false });
    throw cause;
  } finally {
    if (!cleaned && result?.parentObservation.native.noOwnedChildren === true) removeOwnedTemporaryDirectory(scratch);
  }
}
