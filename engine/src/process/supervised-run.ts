/**
 * THE ONE PROCESS SUPERVISOR OF A TEST RUN — the web suite's and the engine
 * suite's, and every nested runner a test launches.
 *
 * A clock and a PID held by a process that is not the one being watched: the
 * native primitive (`engine/guardian/test-process-supervisor.c`, built by
 * `engine/guardian/build.ts`) is a Linux child subreaper holding pidfds, so
 * EVERY descendant of the command — a detached one, one that called `setsid`,
 * one whose parent already exited — is re-parented to it and killed when the
 * command ends, is stopped, or reaches its hard ceiling; if the supervisor
 * itself dies, the command dies with it (a parent-death signal) and the
 * command's process group is ended here. No in-runtime timeout can do this:
 * a synchronous spin blocks the very event loop its timer would need.
 *
 * - {@link superviseCommand}: the asynchronous run (both suites' runners): the
 *   output forwarded to the caller's sinks, a STALL clock (no output for
 *   `stallTimeoutMs`), an external stop, and the receipt.
 * - {@link runBoundedTestProcess}: the synchronous bounded launch a test makes
 *   of a nested runner, with the same receipt.
 * - {@link readSupervisorReceipt}: the fd-3 receipt, read and CHECKED one way.
 * - {@link runCpuBounded}: a TOOL run bounded by its WORK, never its wall
 *   time (the importer's pinned tools), as a PROCESS GROUP: the group's CPU
 *   time (vanished members included) against a budget, a stall only when it
 *   produced no output AND no CPU time for a window, the run lasting until
 *   its pipes close (a grandchild holding them stays bounded), its stdin and
 *   its output held in memory; stopped only through the owned-process
 *   `terminate`, as a group. A `setsid` escapee is the confinement owner's
 *   (NB-1: a cgroup or the native subreaper), never this mode's.
 * - {@link startDetached}: the ONE launch that is deliberately NOT supervised —
 *   a background run that must outlive the process starting it (the promotion
 *   trigger's unattended run), in a session of its own with none of this
 *   process's stdio; it bounds its own work (its commands are supervised).
 *
 * The native binary is built by the caller (`ensureTestProcessSupervisor()`,
 * `engine/guardian/build.ts`) and
 * handed in: this layer runs processes, it builds nothing.
 */
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { constants } from "node:os";
import type { Readable } from "node:stream";

import { HarnessError, InputError } from "../kernel/errors.ts";
import { canonicalJson, sha256 } from "../kernel/integrity.ts";
import { ROOT_POLICY } from "../kernel/root-policy.ts";
import { isProcessAlive, isProcessGroupAlive, isProcessIdentityLive, ownedAnnouncement, ownedChild, processGroupMembers, processTreeMembers, terminate, type GroupMemberSample, type OwnedProcess, type ProcessIdentity } from "./process-facts.ts";
import { adoptIntoOwnedInstrumentLock } from "./instrument-lock-adoption.ts";
import { guarded } from "./fault-policy.ts";
import { snapshotSubprocessBounds, COMMAND_NOT_FOUND, cpuLimitedInvocation, type BoundedEnding, type SubprocessBounds, type SupervisedEnding } from "./subprocess-bounds.ts";

/** The signal a receipt's negative status names (`-15` → `SIGTERM`), or null for an exit status. */
function signalOfStatus(status: number): NodeJS.Signals | null {
  if (status >= 0) return null;
  return (Object.entries(constants.signals).find(([, number]) => number === -status)?.[0] as NodeJS.Signals | undefined) ?? null;
}

/** The receipt the native supervisor writes when it closes cleanly. */
export type TestProcessSupervision = Readonly<{
  commandPid: number;
  /** The command's exit status, or minus its terminating signal. */
  status: number;
  timedOut: boolean;
  interrupted: boolean;
  reaped: readonly Readonly<{ pid: number; status: number; killed: boolean }>[];
  commandKilled: boolean;
  waitedCpuUs: number;
  supervisorCpuUsBeforeReceipt: number;
  /** Every process it killed: the command (when killed) and each killed descendant. */
  killed: readonly number[];
  noOwnedChildren: boolean;
}>;

const isInteger = (value: unknown): value is number => typeof value === "number" && Number.isInteger(value);
const isBoolean = (value: unknown): value is boolean => typeof value === "boolean";

/** The receipt line, checked field by field: a malformed or truncated one is ABSENT, never cast. */
function receiptOf(line: Record<string, unknown>): Omit<TestProcessSupervision, "killed"> | undefined {
  const reaped = line["reaped"];
  if (!isInteger(line["commandPid"]) || !isInteger(line["status"]) || !isBoolean(line["timedOut"]) || !isBoolean(line["interrupted"])
    || !isBoolean(line["commandKilled"]) || !isBoolean(line["noOwnedChildren"]) || !isInteger(line["waitedCpuUs"])
    || !isInteger(line["supervisorCpuUsBeforeReceipt"]) || !Array.isArray(reaped)) return undefined;
  const children = reaped.map((entry: unknown) => {
    const child = entry as Record<string, unknown> | null;
    return child !== null && typeof child === "object" && isInteger(child["pid"]) && isInteger(child["status"]) && isBoolean(child["killed"])
      ? Object.freeze({ pid: child["pid"], status: child["status"], killed: child["killed"] }) : undefined;
  });
  if (children.some((child) => child === undefined)) return undefined;
  return {
    commandPid: line["commandPid"], status: line["status"], timedOut: line["timedOut"], interrupted: line["interrupted"],
    reaped: Object.freeze(children as NonNullable<(typeof children)[number]>[]), commandKilled: line["commandKilled"],
    waitedCpuUs: line["waitedCpuUs"], supervisorCpuUsBeforeReceipt: line["supervisorCpuUsBeforeReceipt"], noOwnedChildren: line["noOwnedChildren"],
  };
}

/**
 * THE SUPERVISOR'S RECEIPT, read one way for every caller: the fd-3 stream is
 * an announcement line (`announcedCommandPid`, written before anything can
 * go wrong — the command's pid, which is its process group) followed, on a
 * clean close, by the receipt proper as the LAST line. `receipt` is
 * `undefined` when the supervisor died before writing it, or wrote a line
 * that is not a receipt.
 */
export function readSupervisorReceipt(text: string): Readonly<{ announcedCommandPid: number | undefined; announcedCommand: ProcessIdentity | undefined; receipt: TestProcessSupervision | undefined }> {
  const lines = text.split("\n").filter((line) => line.trim().length > 0).map((line) => {
    try {
      const parsed: unknown = JSON.parse(line);
      return parsed !== null && typeof parsed === "object" ? parsed as Record<string, unknown> : undefined;
    } catch {
      // A torn last line is a receipt that was never completed: absence.
      return undefined;
    }
  });
  const announced = lines[0]?.["announcedCommandPid"];
  // The command's start time, read by the supervisor while the command was its unreaped child: the identity a later stop is bound to.
  const announcedStart = lines[0]?.["announcedCommandStartTime"];
  const last = lines.at(-1);
  const receipt = last === undefined ? undefined : receiptOf(last);
  return {
    announcedCommandPid: isInteger(announced) ? announced : undefined,
    announcedCommand: isInteger(announced) && isInteger(announcedStart) ? Object.freeze({ pid: announced, startTime: announcedStart }) : undefined,
    receipt: receipt === undefined ? undefined : Object.freeze({ ...receipt, killed: Object.freeze([
      ...(receipt.commandKilled ? [receipt.commandPid] : []),
      ...receipt.reaped.filter((child) => child.killed).map((child) => child.pid),
    ]) }),
  };
}

/** The supervisor's argument vector: `[--pass-fd] <ceiling ms> <grace ms> <command> [args…]`. */
function supervisorArguments(ceilingMs: number, graceMs: number, command: string, args: readonly string[], passFd: boolean): string[] {
  if (!Number.isFinite(ceilingMs) || ceilingMs <= 0 || !Number.isFinite(graceMs) || graceMs <= 0) {
    throw new InputError("A supervised process needs positive finite bounds", "test_process_bounds_invalid");
  }
  return [...(passFd ? ["--pass-fd"] : []), String(Math.ceil(ceilingMs)), String(Math.ceil(graceMs)), command, ...args];
}

/**
 * The supervisor left no receipt: it died before it could kill and reap. Its
 * command died with it (the parent-death signal); whatever the command
 * started and left in the command's process group is ended here. Answers
 * whether a group was killed.
 */
function endOrphanedGroup(announced: ProcessIdentity | undefined): boolean {
  if (announced === undefined || !isProcessGroupAlive(announced.pid)) return false;
  // The one terminator, no grace (SIGKILL sent before it yields): the command's supervisor is gone, nothing to finish for.
  // Owned by the identity the supervisor announced at spawn (pid AND start time): a recycled leader pid is another group.
  void terminate({ group: ownedAnnouncement(announced) }, { graceMs: 0 });
  return true;
}

type WorkStoppingEnding = Exclude<BoundedEnding, "exited" | "unstarted">;

/** Explicit native deadline or the shared work/stall/hang policy; neither silently overrides the other. */
type SupervisionBounds =
  | Readonly<{ hardCeilingMs: number; killGraceMs: number; stallTimeoutMs?: number; watchIntervalMs?: number; workBounds?: never }>
  | Readonly<{ workBounds: SubprocessBounds; hardCeilingMs?: never; killGraceMs?: never; stallTimeoutMs?: never; watchIntervalMs?: never }>;

export type SupervisedCommandOptions = SupervisionBounds & Readonly<{
  /** The native supervisor binary (`ensureTestProcessSupervisor()`). */
  supervisor: string;
  command: string;
  args: readonly string[];
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  /** Where the command's output goes (each chunk as it arrives). */
  onStdout: (chunk: Buffer) => void;
  onStderr: (chunk: Buffer) => void;
  /**
   * The command reports on its own fd 3 (the engine test worker): the caller's
   * sink receives it (the supervisor passes fd 4 through as the command's fd 3).
   */
  onResult?: (chunk: Buffer) => void;
  /** Aborting it stops the command and every descendant (the supervisor's SIGTERM path). */
  stop?: AbortSignal;
  /** Stops the run when THIS process receives SIGINT, SIGTERM or SIGHUP (an operator's Ctrl-C takes every descendant down too). */
  killOnInterrupt?: boolean;
}>;

export type SupervisedCommand = Readonly<{
  /** The command's own exit code, or 1 for any run this supervision ended (a killed run is a failed run). */
  exitCode: number;
  /** Why it ended: its own exit, a stall kill, the hard ceiling, a stop or signal, or a supervisor that left no receipt. */
  ending: SupervisedEnding;
  elapsedMs: number;
  /** The admitted known-field work policy, when selected; never reread from a mutable caller. */
  workBounds?: SubprocessBounds;
  /** The receipt; absent only when `ending` is `unverified`. */
  supervision: TestProcessSupervision | undefined;
  /** The command's process group was killed because no receipt came. */
  orphanedGroupKilled: boolean;
  /** The command's own exit status (minus a signal), or null without a receipt. */
  status: number | null;
  /** The signal that ended the command (from the receipt's status), or null. */
  signal: NodeJS.Signals | null;
  /** Every output pipe reached its end (the run settled on `close`, not on the kill grace after `exit`). */
  outputComplete: boolean;
}>;

/**
 * Runs `command` under the native supervisor. A work-bound call shares the
 * CPU/stall/output/hang policy with `runCpuBounded`, while retaining native
 * descendant cleanup, streaming output and interruption. Explicit deadline
 * calls retain `hardCeilingMs`/`stallTimeoutMs`. EXIT-BACKED: the supervisor's own exit
 * settles the run (a descendant holding the pipes cannot keep it open past
 * the kill grace).
 */
export function superviseCommand(options: SupervisedCommandOptions): Promise<SupervisedCommand> {
  const requestedWorkBounds = options.workBounds;
  const workBounds = requestedWorkBounds === undefined ? undefined : snapshotSubprocessBounds(requestedWorkBounds);
  const killGraceMs = workBounds?.killGraceMs ?? options.killGraceMs;
  const ceilingMs = workBounds?.hangBackstopMs ?? options.hardCeilingMs;
  if (killGraceMs === undefined || ceilingMs === undefined) throw new InputError("A supervised process needs positive finite bounds", "test_process_bounds_invalid");
  const invocation = workBounds === undefined
    ? { command: options.command, args: options.args }
    : cpuLimitedInvocation(options.command, options.args, workBounds);
  const passFd = options.onResult !== undefined;
  const args = supervisorArguments(ceilingMs, killGraceMs, invocation.command, invocation.args, passFd);
  const startedAt = Date.now();
  const workStartedAt = performance.now();
  let lastOutputAt = startedAt;
  let outputBytes = 0;
  let workIdentity: OwnedProcess | undefined;
  let workAccountant: ReturnType<typeof cpuAccountant> | undefined;
  let workEnding: WorkStoppingEnding | undefined;
  const observeWork = workBounds === undefined ? undefined : workBoundObserver(workBounds, workStartedAt);
  // fd 3 carries the supervisor's receipt (the command never inherits it); fd
  // 4, when passed, becomes the command's fd 3. No stdin: the command leads
  // its own process group, and a background group reading a terminal stops.
  // The supervisor leads a group of its own too (detached): a terminal's
  // Ctrl-C reaches this process alone, which forwards ONE stop; had it also
  // reached the supervisor, the forwarded stop would be its second, which
  // kills at once and skips the grace (wf-1b3a-correctness L3). If this
  // process dies instead, the supervisor's parent-death signal stops it.
  // Inside an admitted heavy run, the supervisor is born under the run's caps
  // (this process is in the run's scope and CPU-time limit:
  // src/process/instrument-lock.ts).
  const child: ChildProcess = spawn(options.supervisor, args, {
    detached: true,
    stdio: ["ignore", "pipe", "pipe", "pipe", ...(passFd ? ["pipe" as const] : [])],
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  });
  // An admitted run's record stays live while THIS supervisor lives
  // (src/process/instrument-lock-adoption.ts): the supervisor ends only after
  // the command's whole process tree is gone, so a run's owner killed
  // outright never drops its record under a command still running.
  if (child.pid !== undefined) adoptIntoOwnedInstrumentLock(child.pid);
  const receipt: Buffer[] = [];
  // A stop is delivered once the supervisor has ANNOUNCED its command (its
  // first receipt bytes): before that it may not yet hold its signals, and a
  // SIGTERM would kill it with no receipt instead of stopping the command.
  let announced = false;
  let stopPending = false;
  (child.stdio[3] as Readable).on("data", guarded("process.supervised-run.receipt", (chunk: Buffer) => {
    receipt.push(chunk);
    if (announced) return;
    announced = true;
    // Forward an earlier stop before measurement can fault or return through guarded.
    if (stopPending) child.kill("SIGTERM");
    if (workBounds !== undefined) {
      try {
        const identity = ownedChild(child);
        workIdentity = identity;
        // The native supervisor remains the reaper of descendants that detach.
        // Its own periodic housekeeping is excluded from child progress.
        workAccountant = cpuAccountant(() => processTreeMembers(identity));
      } catch (error) {
        // A child already gone is answered by its complete native receipt below.
        if (child.pid !== undefined && isProcessAlive(child.pid)) {
          stopForWork("unmeasurable");
          // The enclosing guarded receipt callback attributes and reports the fault.
          throw error;
        }
      }
    }
  }));
  child.stdout!.on("data", guarded("process.supervised-run.stdout", (chunk: Buffer) => { outputBytes += chunk.length; lastOutputAt = Date.now(); options.onStdout(chunk); }));
  child.stderr!.on("data", guarded("process.supervised-run.stderr", (chunk: Buffer) => { outputBytes += chunk.length; lastOutputAt = Date.now(); options.onStderr(chunk); }));
  if (passFd) (child.stdio[4] as Readable).on("data", guarded("process.supervised-run.result", (chunk: Buffer) => options.onResult!(chunk)));
  let stalledKill = false;
  let stopped = false;
  const tellSupervisor = (): void => {
    if (announced) child.kill("SIGTERM");
    else stopPending = true;
  };
  const stop = guarded("process.supervised-run.stop", (): void => {
    stopped = true;
    tellSupervisor();
  });
  const stopForWork = (ending: WorkStoppingEnding): void => {
    if (workEnding !== undefined || stopped || stalledKill) return;
    workEnding = ending;
    tellSupervisor();
  };
  if (options.stop?.aborted === true) stop();
  else options.stop?.addEventListener("abort", stop, { once: true });
  const interruptSignals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  if (options.killOnInterrupt === true) for (const signal of interruptSignals) process.on(signal, stop);
  const stallTimeoutMs = options.stallTimeoutMs;
  const watch = stallTimeoutMs === undefined ? undefined : setInterval(guarded("process.supervised-run.stall-watch", () => {
    if (stalledKill || stopped || Date.now() - lastOutputAt <= stallTimeoutMs) return;
    stalledKill = true;
    tellSupervisor();
  }), options.watchIntervalMs ?? ROOT_POLICY.verification.testRunSupervision.watchIntervalMs);
  const workWatch = workBounds === undefined ? undefined : setInterval(guarded("process.supervised-run.work-watch", () => {
    if (workEnding !== undefined || stopped || workAccountant === undefined || workIdentity === undefined || observeWork === undefined) return;
    const sample = workAccountant.sample();
    if (sample.members === 0) {
      if (isProcessIdentityLive(workIdentity)) stopForWork("unmeasurable");
      return;
    }
    observeWork.observe(sample, outputBytes, performance.now(), stopForWork);
  }), workBounds.pollMs);
  return new Promise((resolveRun) => {
    let settled = false;
    const settle = (outputComplete: boolean): void => {
      if (settled) return;
      settled = true;
      if (watch !== undefined) clearInterval(watch);
      if (workWatch !== undefined) clearInterval(workWatch);
      options.stop?.removeEventListener("abort", stop);
      if (options.killOnInterrupt === true) for (const signal of interruptSignals) process.removeListener(signal, stop);
      const elapsedMs = Date.now() - startedAt;
      const { announcedCommand, receipt: supervision } = readSupervisorReceipt(Buffer.concat(receipt).toString("utf8"));
      if (supervision === undefined) {
        resolveRun(Object.freeze({ exitCode: 1, ending: "unverified", elapsedMs, ...(workBounds === undefined ? {} : { workBounds }), supervision, orphanedGroupKilled: endOrphanedGroup(announcedCommand), status: null, signal: null, outputComplete }));
        return;
      }
      const ended = (ending: SupervisedCommand["ending"], exitCode = 1): void =>
        resolveRun(Object.freeze({ exitCode, ending, elapsedMs, ...(workBounds === undefined ? {} : { workBounds }), supervision, orphanedGroupKilled: false, status: supervision.status, signal: signalOfStatus(supervision.status), outputComplete }));
      // The complete native wait counter closes the gaps between live samples,
      // including short-lived and detached descendants reaped by this owner.
      if (workBounds !== undefined && (workEnding === undefined || workEnding === "stalled") && !stopped) {
        const completedResourceEnding = workResourceEnding(workBounds, supervision.waitedCpuUs / 1_000, outputBytes);
        if (completedResourceEnding !== undefined) workEnding = completedResourceEnding;
        if (workEnding === undefined && signalOfStatus(supervision.status) === "SIGXCPU") workEnding = "cpu-rlimit";
      }
      const effectiveWorkEnding = resolveCpuBoundedStop(workEnding, signalOfStatus(supervision.status), null, null);
      if (effectiveWorkEnding !== undefined) ended(effectiveWorkEnding);
      else if (workBounds !== undefined && signalOfStatus(supervision.status) === "SIGXCPU") ended("cpu-rlimit");
      else if (stalledKill) ended("stalled");
      else if (stopped) ended("stopped");
      else if (supervision.timedOut) ended(workBounds === undefined ? "ceiling" : "hung");
      else if (supervision.interrupted || supervision.status < 0) ended("signal");
      else ended("exited", supervision.status);
    };
    // A supervisor that could not even start (a missing binary) leaves no
    // receipt: the run settles as unverified, never as an unhandled error.
    const settleIncomplete = guarded("process.supervised-run.settle", () => settle(false));
    child.once("error", settleIncomplete);
    child.on("close", guarded("process.supervised-run.close", () => settle(true)));
    child.on("exit", guarded("process.supervised-run.exit", () => { setTimeout(settleIncomplete, killGraceMs).unref(); }));
  });
}

/** The one constant-size observation retained by the work-bounded runner. No command, environment or output content. */
export type CpuBoundedObservation = Readonly<{
  afterMs: number;
  cpuMs: number;
  runMs: number;
  waitMs: number;
  runnable: boolean;
  members: number;
  outputBytes: number;
  progressCpuMs: number;
  progressRunMs: number;
  idleMs: number;
  previousWaitMs: number;
  previousPollAfterMs: number;
  previousOutputBytes: number;
  leaderRunning: boolean;
  closed: boolean;
  nativeExit: Readonly<{ status: number | null; signal: NodeJS.Signals | null }> | null;
}>;

/** Requested cause and actual termination remain separate facts, including a no-op stop after native exit. */
export type CpuBoundedDiagnostics = Readonly<{
  admittedBounds: SubprocessBounds;
  elapsedMs: number;
  lastObservation: CpuBoundedObservation | null;
  stopRequest: Readonly<{ ending: BoundedEnding; observation: CpuBoundedObservation | null }> | null;
  termination: Awaited<ReturnType<typeof terminate>> | null;
}>;

/** Passive observation after the shared owner decides; return values are never classification inputs. */
export type CpuBoundedObservationEvent = Readonly<{ phase: "watch" | "termination"; diagnostics: CpuBoundedDiagnostics }>;

/** What a {@link runCpuBounded} run answered. */
export type CpuBoundedRun = Readonly<{
  ending: BoundedEnding;
  /** Its exit status (`null` when a signal or a stop ended it, or it never started). */
  status: number | null;
  signal: NodeJS.Signals | null;
  stdout: Buffer;
  stderr: Buffer;
  /** The CPU time last read for its group, in ms (`null` when never read). */
  cpuMs: number | null;
  /** Why it did not start, when `unstarted`. */
  startError: string | null;
  /** Bounded scalar facts retained by the shared owner, never a sample history. */
  diagnostics: CpuBoundedDiagnostics;
}>;

/** Known-field copies only: structurally compatible diagnostic extras never enter a report or observer. */
function cpuBoundedExitSnapshot(exit: Readonly<{ status: number | null; signal: NodeJS.Signals | null }> | null): Readonly<{ status: number | null; signal: NodeJS.Signals | null }> | null {
  return exit === null ? null : Object.freeze({ status: exit.status, signal: exit.signal });
}

function cpuBoundedObservationSnapshot(observation: CpuBoundedObservation | null): CpuBoundedObservation | null {
  return observation === null ? null : Object.freeze({
    afterMs: observation.afterMs, cpuMs: observation.cpuMs, runMs: observation.runMs, waitMs: observation.waitMs,
    runnable: observation.runnable, members: observation.members, outputBytes: observation.outputBytes,
    progressCpuMs: observation.progressCpuMs, progressRunMs: observation.progressRunMs, idleMs: observation.idleMs,
    previousWaitMs: observation.previousWaitMs, previousPollAfterMs: observation.previousPollAfterMs,
    previousOutputBytes: observation.previousOutputBytes, leaderRunning: observation.leaderRunning,
    closed: observation.closed, nativeExit: cpuBoundedExitSnapshot(observation.nativeExit),
  });
}

function cpuBoundedDiagnosticsSnapshot(diagnostics: CpuBoundedDiagnostics): CpuBoundedDiagnostics {
  const stop = diagnostics.stopRequest;
  const termination = diagnostics.termination;
  return Object.freeze({
    admittedBounds: snapshotSubprocessBounds(diagnostics.admittedBounds), elapsedMs: diagnostics.elapsedMs,
    lastObservation: cpuBoundedObservationSnapshot(diagnostics.lastObservation),
    stopRequest: stop === null ? null : Object.freeze({ ending: stop.ending, observation: cpuBoundedObservationSnapshot(stop.observation) }),
    termination: termination === null ? null : Object.freeze({ ending: termination.ending, waitedMs: termination.waitedMs }),
  });
}

/** One safe diagnostic projection for every bounded-run assertion or report. Buffers and arbitrary error text stay private. */
export function boundedRunDiagnostic(run: CpuBoundedRun): string {
  return canonicalJson({
    ending: run.ending, status: run.status, signal: run.signal, cpuMs: run.cpuMs,
    startError: run.startError === null ? null : { bytes: Buffer.byteLength(run.startError), sha256: sha256(run.startError) },
    stdoutBytes: run.stdout.length, stderrBytes: run.stderr.length,
    diagnostics: cpuBoundedDiagnosticsSnapshot(run.diagnostics),
  });
}

/**
 * The final requested-stop arbitration, after the runner has awaited owned cleanup.
 * This pure boundary does not observe a signal, infer its origin, or stop a process.
 * Policy tests may supply explicit hypothetical signal facts; those are not native observations.
 */
export function resolveCpuBoundedStop<Ending extends BoundedEnding>(
  requested: Ending | undefined,
  observedSignal: NodeJS.Signals | null | undefined,
  observation: Pick<CpuBoundedObservation, "members" | "nativeExit"> | null | undefined,
  termination: CpuBoundedDiagnostics["termination"],
): Ending | undefined {
  const preserveNativeEnding = requested === "stalled" && (observedSignal === "SIGXCPU" ||
    (observation?.members === 0 && observation.nativeExit !== null && termination?.ending === "gone"));
  return preserveNativeEnding ? undefined : requested;
}

/**
 * The group's accumulated work, sampled: its CPU time (clock ticks, members and reaped children: the budget),
 * the time its threads ran and waited for a core (the scheduler's exact ns: the stall judgement), each live
 * member's own plus the last sample of every member that vanished (a vanished member's CPU is kept unless its
 * parent is a live member, whose reaped-child time now holds it; its run and wait time are always kept), and
 * whether any member is runnable right now.
 */
type CpuWorkSample = Readonly<{ cpuMs: number; runMs: number; waitMs: number; runnable: boolean; members: number }>;

function cpuAccountant(readMembers: () => readonly GroupMemberSample[]): Readonly<{ sample: () => CpuWorkSample }> {
  const last = new Map<string, Readonly<{ ppid: number; cpuMs: number; runMs: number; waitMs: number }>>();
  const goneCpu = new Map<string, number>();
  const goneRun = new Map<string, number>();
  const goneWait = new Map<string, number>();
  const sum = (values: Iterable<number>): number => [...values].reduce((total, value) => total + value, 0);
  return {
    sample: () => {
      const members = readMembers();
      const live = new Map(members.map((member) => [`${String(member.pid)}:${String(member.startTime)}`, member]));
      const livePids = new Set(members.map((member) => member.pid));
      for (const [key, seen] of last) {
        if (live.has(key)) continue;
        // Vanished: its CPU is in a live parent's reaped-child time, or it is kept here; its run and wait are kept here.
        if (!livePids.has(seen.ppid)) goneCpu.set(key, seen.cpuMs);
        goneRun.set(key, seen.runMs);
        goneWait.set(key, seen.waitMs);
        last.delete(key);
      }
      for (const [key, member] of live) last.set(key, { ppid: member.ppid, cpuMs: member.cpuMs, runMs: member.runMs, waitMs: member.waitMs });
      const held = [...last.values()];
      return {
        cpuMs: sum(held.map((member) => member.cpuMs)) + sum(goneCpu.values()),
        runMs: sum(held.map((member) => member.runMs)) + sum(goneRun.values()),
        waitMs: sum(held.map((member) => member.waitMs)) + sum(goneWait.values()),
        runnable: members.some((member) => member.runnable),
        members: members.length,
      };
    },
  };
}

/** Resource bounds are checked both while running and against complete native output/work on close. */
function workResourceEnding(bounds: SubprocessBounds, cpuMs: number, outputBytes: number, elapsedMs?: number): WorkStoppingEnding | undefined {
  if (cpuMs > bounds.cpuBudgetMs) return "cpu-exhausted";
  if (outputBytes > bounds.outputBytes) return "output-exceeded";
  if (elapsedMs !== undefined && elapsedMs >= bounds.hangBackstopMs) return "hung";
  return undefined;
}

type WorkProgressState = {
  progressCpuMs: number;
  progressRunMs: number;
  idleMs: number;
  lastWaitMs: number;
  lastPollAt: number;
  lastOutputBytes: number;
};

/** One work decision owner; diagnostic consumers observe its state without recomputing it. */
function workBoundObserver(bounds: SubprocessBounds, startedAt: number): Readonly<{
  state: Readonly<WorkProgressState>;
  observe: (sample: CpuWorkSample, outputBytes: number, now: number, stop: (ending: WorkStoppingEnding) => void) => void;
}> {
  const state: WorkProgressState = { progressCpuMs: 0, progressRunMs: 0, idleMs: 0, lastWaitMs: 0, lastPollAt: startedAt, lastOutputBytes: 0 };
  return Object.freeze({ state, observe: ({ cpuMs, runMs, waitMs, runnable }: CpuWorkSample, outputBytes: number, now: number, stop: (ending: WorkStoppingEnding) => void): void => {
    const resourceEnding = workResourceEnding(bounds, cpuMs, outputBytes, now - startedAt);
    if (resourceEnding !== undefined) stop(resourceEnding);
    else if (outputBytes > state.lastOutputBytes || cpuMs > state.progressCpuMs || runMs > state.progressRunMs) {
      state.progressCpuMs = cpuMs;
      state.progressRunMs = runMs;
      state.idleMs = 0;
    } else {
      if (!runnable) state.idleMs += Math.max(0, now - state.lastPollAt - (waitMs - state.lastWaitMs));
      if (state.idleMs >= bounds.stallMs) stop("stalled");
    }
    state.lastWaitMs = waitMs;
    state.lastPollAt = now;
    state.lastOutputBytes = outputBytes;
  } });
}

/**
 * THE ONE BOUNDED SUBPROCESS RUN: `command` bounded by its WORK under
 * {@link SubprocessBounds} (src/process/subprocess-bounds.ts), as a PROCESS
 * GROUP: the command leads a group of its own (`detached`), exec'd under the
 * kernel's CPU limit (`cpuLimitedInvocation`: its pid is the one spawned),
 * `input` goes to its stdin, and its output is held in memory. The run lasts
 * until its output pipes CLOSE — a descendant that inherited them keeps the
 * run going after the leader exits, and stays under the same bounds. Every
 * `pollMs` the group's CPU (its members' and the work of every member that
 * vanished: {@link cpuAccountant}) and its output are read; the GROUP is
 * stopped — only through the owned-process `terminate`, by its process group
 * — when it spent `cpuBudgetMs`, when its output passed `outputBytes`, when it
 * produced no output and no CPU work for `stallMs` of the time it COULD run
 * (its run-queue wait taken out: a process a busy host starves is never a
 * stall; a grandchild holding the pipe asleep is one), when
 * it is still running at `hangBackstopMs` of wall time (hung), or when procfs
 * cannot measure a group whose leader still runs. After a stop, a pipe still
 * open past `killGraceMs` is let go: only a process OUTSIDE the group can hold
 * it. Observed native SIGXCPU ends `cpu-rlimit` under the admitted CPU limit; its origin is unknown.
 * After cleanup it outranks an inferred stall, while stronger bound decisions retain priority.
 *
 * NB-1, STATED: a group is the bound of a COOPERATIVE command (the pinned
 * tools, the harness's own steps). A descendant that calls `setsid` leaves the
 * group and escapes the budget, the stall and the stop; the kernel's CPU limit
 * still ends each such process, but it is PER PROCESS (an escapee that forks
 * starts a fresh count), so it bounds each escapee's work, never their sum.
 * Containing an UNTRUSTED command is the confinement owner's (a cgroup scope,
 * as the instrument lock's per-run caps, or the native subreaper of the
 * test-run mode), never this mode's.
 *
 * It never answers a refusal: the caller maps the ending to its own
 * (`boundedEnding` words it).
 */
export async function runCpuBounded(
  command: string,
  args: readonly string[],
  options: Readonly<{ cwd: string; env?: Readonly<Record<string, string | undefined>>; input?: Buffer; bounds: SubprocessBounds; onObservation?: (event: CpuBoundedObservationEvent) => void }>,
): Promise<CpuBoundedRun> {
  const bounds = snapshotSubprocessBounds(options.bounds);
  const admittedBounds = bounds;
  const onObservation = options.onObservation;
  const invocation = cpuLimitedInvocation(command, args, bounds);
  // No `env`: the command inherits this process's environment (a child the harness runs as itself).
  const child = spawn(invocation.command, [...invocation.args], { cwd: options.cwd, ...(options.env === undefined ? {} : { env: options.env }), detached: true, stdio: ["pipe", "pipe", "pipe"] });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  let outputBytes = 0;
  let stopping: BoundedEnding | undefined;
  let cpuMs: number | null = null;
  let closed = false;
  let exitStatus: Readonly<{ status: number | null; signal: NodeJS.Signals | null }> | undefined;
  let release: (() => void) | undefined;
  const ended = new Promise<Readonly<{ error?: Error }>>((resolveEnd) => {
    release = () => resolveEnd({});
    child.once("error", guarded("process.cpu-bounded.error", (error: Error) => resolveEnd({ error })));
    child.once("exit", guarded("process.cpu-bounded.exit", (status: number | null, signal: NodeJS.Signals | null) => { exitStatus = { status, signal }; }));
    child.once("close", guarded("process.cpu-bounded.close", (status: number | null, signal: NodeJS.Signals | null) => {
      closed = true;
      exitStatus ??= { status, signal };
      resolveEnd({});
    }));
  });
  const collect = (into: Buffer[]) => (chunk: Buffer): void => {
    into.push(chunk);
    outputBytes += chunk.length;
  };
  child.stdout.on("data", guarded("process.cpu-bounded.stdout", collect(stdout)));
  child.stderr.on("data", guarded("process.cpu-bounded.stderr", collect(stderr)));
  // A command that exits before reading all its input ends the pipe: its status says why, never this write.
  child.stdin.on("error", guarded("process.cpu-bounded.stdin", (error: Error) => void stderr.push(Buffer.from(`(stdin: ${error.message})\n`))));
  child.stdin.end(options.input ?? Buffer.alloc(0));
  // Taken at once, while the child is ours and alive; a child that already ended needs no watch.
  const leaderRunning = (): boolean => child.exitCode === null && child.signalCode === null;
  let owned: OwnedProcess | undefined;
  if (child.pid !== undefined) {
    try {
      owned = ownedChild(child);
    } catch (error) {
      // Only a child that already ENDED may go unowned (asked of procfs: Node's exit
      // event can lag the kernel's reaping); a live one we cannot own is a refusal.
      if (isProcessAlive(child.pid)) throw error;
    }
  }
  const accountant = owned === undefined ? undefined : cpuAccountant(() => processGroupMembers(owned.pid));
  // A stopped run answers only once the terminator has seen its group gone: its pipes can close (a member
  // that closes them on SIGTERM, or simply the exit's file close) before the process itself is gone.
  let stopped: Promise<unknown> | undefined;
  let lastObservation: CpuBoundedObservation | null = null;
  let stopRequest: CpuBoundedDiagnostics["stopRequest"] = null;
  let terminationResult: CpuBoundedDiagnostics["termination"] = null;
  const stop = (ending: BoundedEnding): void => {
    if (stopping !== undefined || owned === undefined) return;
    stopping = ending;
    stopRequest = Object.freeze({ ending, observation: lastObservation });
    stopped = terminate({ group: owned }, { graceMs: bounds.killGraceMs }).then(guarded("process.cpu-bounded.stopped", (termination: Awaited<ReturnType<typeof terminate>>) => {
      terminationResult = termination;
      // The group is gone; a pipe still open now is held outside it (NB-1): let it go after the grace.
      setTimeout(guarded("process.cpu-bounded.release", () => {
        if (closed) return;
        child.stdout.destroy();
        child.stderr.destroy();
        release?.();
      }), bounds.killGraceMs).unref();
      publishObservation?.("termination");
    }));
  };
  const startedAt = performance.now();
  // Progress is new output, or ANY work since the last progress (CPU time, or the scheduler's exact run time:
  // a slice too short for a clock tick still counts). The no-progress window counts only time the group COULD
  // have run: an interval it spent waiting for a core (its run-queue wait grew), or one it ends runnable but
  // not yet scheduled (the kernel adds a wait only when the thread next runs), never counts. A process a busy
  // host starves is never judged stalled: a load threshold would judge the host, not the command.
  const observeWork = workBoundObserver(bounds, startedAt);
  const watch = setInterval(guarded("process.cpu-bounded.watch", () => {
    if (stopping !== undefined || closed || owned === undefined || accountant === undefined) return;
    const sample = accountant.sample();
    const { cpuMs: read, runMs, waitMs, runnable, members } = sample;
    const previousWaitMs = observeWork.state.lastWaitMs;
    const previousPollAfterMs = observeWork.state.lastPollAt - startedAt;
    const previousOutputBytes = observeWork.state.lastOutputBytes;
    const observation = (now: number): CpuBoundedObservation => Object.freeze({
      afterMs: now - startedAt, cpuMs: read, runMs, waitMs, runnable, members, outputBytes,
      progressCpuMs: observeWork.state.progressCpuMs, progressRunMs: observeWork.state.progressRunMs,
      idleMs: observeWork.state.idleMs, previousWaitMs, previousPollAfterMs, previousOutputBytes,
      leaderRunning: leaderRunning(), closed, nativeExit: cpuBoundedExitSnapshot(exitStatus ?? null),
    });
    if (members === 0 && leaderRunning() && isProcessIdentityLive(owned)) {
      lastObservation = observation(performance.now());
      stop("unmeasurable");
      publishObservation?.("watch");
      return;
    }
    cpuMs = read;
    const now = performance.now();
    lastObservation = observation(now);
    observeWork.observe(sample, outputBytes, now, (ending) => {
      lastObservation = observation(now);
      stop(ending);
    });
    lastObservation = observation(now);
    publishObservation?.("watch");
  }), bounds.pollMs);
  const diagnostics = (): CpuBoundedDiagnostics => cpuBoundedDiagnosticsSnapshot({
    admittedBounds, elapsedMs: performance.now() - startedAt, lastObservation, stopRequest, termination: terminationResult,
  });
  const publishObservation = onObservation === undefined ? undefined : guarded(
    "process.cpu-bounded.observation",
    (phase: CpuBoundedObservationEvent["phase"]): void => onObservation(Object.freeze({ phase, diagnostics: diagnostics() })),
  );
  try {
    const end = await ended;
    if (stopped !== undefined) await stopped;
    const finalDiagnostics = diagnostics();
    const stopObservation = finalDiagnostics.stopRequest?.observation;
    // A native SIGXCPU is an observed ending, not proof that the CPU limit generated it.
    // Only an inferred stall yields to it, or to a native exit after an empty-group no-op stop.
    // Stronger bounds retain their decisions; the existing cleanup and both diagnostic facts stay intact.
    const effectiveStopping = resolveCpuBoundedStop(stopping, exitStatus?.signal, stopObservation, finalDiagnostics.termination);
    // The shell found no such command (on the run's PATH, or as a path): it never started.
    const missing = effectiveStopping === undefined && exitStatus?.status === COMMAND_NOT_FOUND.status && Buffer.concat(stderr).toString("utf8").trim() === COMMAND_NOT_FOUND.marker;
    if (missing) return Object.freeze({ ending: "unstarted", status: null, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), cpuMs, startError: "ENOENT", diagnostics: finalDiagnostics });
    return Object.freeze({
      ending: end.error !== undefined ? "unstarted" : effectiveStopping ?? (exitStatus?.signal === "SIGXCPU" ? "cpu-rlimit" : "exited"),
      status: exitStatus?.status ?? null,
      signal: exitStatus?.signal ?? null,
      stdout: Buffer.concat(stdout),
      stderr: Buffer.concat(stderr),
      cpuMs,
      startError: end.error === undefined ? null : (end.error as NodeJS.ErrnoException).code ?? end.error.message,
      diagnostics: finalDiagnostics,
    });
  } finally {
    clearInterval(watch);
  }
}

/**
 * The lines a runner prints when a supervised run ends, spelled once for both
 * suites: the descendants the supervisor had to kill, and a hard-ceiling kill.
 */
/**
 * Starts `command` DETACHED (see the header): a new session, stdin and stdout
 * nowhere, stderr this process's when `stderr` is `"inherit"` (a notice the
 * person who triggered it should see), the open file `stderr` names when it is
 * a descriptor (the run's log; the caller closes its copy), else nowhere;
 * unreferenced so this process may exit at once. Answers its pid. A launch
 * that fails to start is thrown.
 */
export function startDetached(command: string, args: readonly string[], options: Readonly<{ cwd: string; env: NodeJS.ProcessEnv; stderr: "ignore" | "inherit" | number }>): number {
  const child = spawn(command, [...args], { cwd: options.cwd, env: options.env, detached: true, stdio: ["ignore", "ignore", options.stderr] });
  let failure: Error | undefined;
  // A launch that cannot start reports it as an event (never uncaught): the pid below says so.
  child.once("error", guarded("process.detached-launch.error", (error: Error) => { failure = error; }));
  if (child.pid === undefined) throw new HarnessError(`could not start ${command} in the background${failure === undefined ? "" : `: ${failure.message}`}`, "detached_launch_failed");
  child.unref();
  return child.pid;
}

export function supervisedEndingLines(run: SupervisedCommand, hardCeilingMs: number): readonly string[] {
  const killed = (run.supervision?.reaped ?? []).filter((entry) => entry.killed).map((entry) => entry.pid);
  return [
    ...(killed.length > 0 ? [`[run-tests] killed ${String(killed.length)} process(es) the run left running: ${killed.join(", ")}`] : []),
    ...(run.ending === "ceiling" ? [`[run-tests] HARD CEILING: the run was still going after ${String(hardCeilingMs)}ms; it and every process it started were killed.`] : []),
  ];
}

/**
 * A NESTED runner launch a test makes, bounded and synchronous: the command
 * runs under the supervisor with `timeoutMs` as its ceiling. Its own call is
 * bounded too (the ceiling plus two graces): a supervisor that cannot close
 * (a descendant holding its pipes after it was killed) never hangs the test
 * that launched it — the command's process group is ended and the launch
 * refused as unverified.
 */
export function runBoundedTestProcess(
  supervisor: string,
  command: string,
  arguments_: readonly string[],
  options: Readonly<{ timeoutMs: number; killGraceMs: number; env?: NodeJS.ProcessEnv; cwd?: string }>,
) {
  const grace = options.killGraceMs;
  const args = supervisorArguments(options.timeoutMs, grace, command, arguments_, false);
  const result = spawnSync(supervisor, args, {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe", "pipe"],
    timeout: options.timeoutMs + 2 * grace, killSignal: "SIGKILL",
    env: options.env, cwd: options.cwd, maxBuffer: ROOT_POLICY.receipts.immutableExecution.maximumBytes,
  });
  const { announcedCommandPid, announcedCommand, receipt: supervision } = readSupervisorReceipt(result.output[3] ?? "");
  if (result.error || result.status !== 0 || supervision === undefined) {
    const groupKilled = endOrphanedGroup(announcedCommand);
    throw new HarnessError(
      `The nested test supervisor did not close with a receipt${groupKilled ? `; its command's process group ${String(announcedCommandPid)} was killed` : ""}`,
      "test_process_supervisor_failed",
    );
  }
  return {
    pid: supervision.commandPid,
    status: supervision.status >= 0 ? supervision.status : null,
    signal: signalOfStatus(supervision.status),
    stdout: result.stdout,
    stderr: result.stderr,
    error: supervision.timedOut || supervision.interrupted
      ? new HarnessError("The nested test exceeded its execution boundary", "test_process_boundary_exceeded") : undefined,
    supervision,
  };
}
