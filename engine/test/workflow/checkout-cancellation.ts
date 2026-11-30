/** Static, typed native first-outcome fixture; never evaluates caller-supplied source. */
import assert from "node:assert/strict";
import childProcess, { spawnSync } from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { appendFileSync, existsSync, readFileSync, statSync, watch, writeFileSync, writeSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { fileURLToPath } from "node:url";

import type { CheckoutCommand, CheckoutCommandRunner, CheckoutStep } from "../../src/workflow/checkout-setup.ts";

export type FirstOutcomeFixtureMode = "environmental" | "failed" | "ceiling-once" | "hangs";
const ENTRY = fileURLToPath(import.meta.url);
const REPORT = "checkout first-outcome cancellation fixture";

function fixtureRoot(root: string): void {
  assert.ok(isAbsolute(root), "the owning test supplies its registered private root");
  assert.equal(statSync(root).isDirectory(), true);
  assert.equal(statSync(root).mode & 0o777, 0o700);
  assert.equal(existsSync(join(root, ".git")), false, "a Git repository root is not a fixture destination");
}

/** Run the fixed program via a normal argv vector, not node -e or a shell. */
export function firstOutcomeFixtureCommand(mode: FirstOutcomeFixtureMode, timeoutMs = 30_000): CheckoutCommand {
  return { cwd: ".", argv: [process.execPath, ENTRY, mode], timeoutMs };
}

async function cancelledDriver(supervisor: string): Promise<CheckoutStep> {
  (await import("../../src/runtime/cli-debug.ts")).bootstrapProcess({ role: "cli" });
  const [{ runCheckoutCommand }, { createCollectingSink, configureDebugSystem, resetDebugSystem }, { DEBUG_CONFIG_DEFAULTS }, { subprocessBounds }, policy] = await Promise.all([
    import("../../src/workflow/checkout-setup.ts"), import("../../src/shared/debug/debug-system.ts"), import("../../src/shared/debug/debug-config.ts"),
    import("../../src/workflow/workflow-config.ts"), import("../../src/process/fault-policy.ts"),
  ]);
  const sink = createCollectingSink();
  configureDebugSystem({ ...DEBUG_CONFIG_DEFAULTS, enabled: true, level: "info", categories: ["workflow"], sinks: { enabledSinks: ["collecting"] } }, [sink]);
  const root = process.cwd();
  fixtureRoot(root);
  assert.ok(isAbsolute(supervisor));
  assert.equal(process.env.NODE_TEST_CONTEXT, undefined, "ordinary driver has no test-worker protocol");
  const watcher = watch(root);
  const ready = new Promise<void>((resolveReady, rejectReady) => {
    watcher.on("change", () => { if (existsSync(join(root, "ready"))) resolveReady(); });
    watcher.once("error", rejectReady);
  });
  const originalSpawn = childProcess.spawn;
  let received!: () => void;
  const receipt = new Promise<void>((resolveReceipt) => { received = resolveReceipt; });
  let deliver: (() => void) | undefined;
  let restore: (() => void) | undefined;
  let faultPending = false;
  let measurementFaults = 0;
  let terms = 0;
  childProcess.spawn = ((...args: Parameters<typeof originalSpawn>) => {
    const child = originalSpawn(...args);
    if (args[0] !== supervisor) return child;
    const channel = child.stdio[3];
    assert.ok(channel);
    const emit = channel.emit;
    const held: unknown[][] = [];
    let delivered = false;
    channel.emit = function (event: string | symbol, ...values: unknown[]): boolean {
      if (event !== "data" || delivered) return emit.call(this, event, ...values);
      held.push(values); received(); return true;
    };
    deliver = () => { delivered = true; for (const values of held.splice(0)) emit.call(channel, "data", ...values); };
    restore = () => { channel.emit = emit; };
    return new Proxy(child, { get(target, key, receiver) {
      if (key === "pid" && faultPending) { faultPending = false; measurementFaults += 1; throw new Error("CANCELLED_MEASUREMENT_SETUP_FAULT"); }
      if (key === "kill") return (signal?: Parameters<typeof child.kill>[0]) => { if (signal === "SIGTERM") terms += 1; return target.kill(signal); };
      return Reflect.get(target, key, receiver);
    } });
  }) as typeof originalSpawn;
  syncBuiltinESMExports();
  const runner: CheckoutCommandRunner = {
    supervisor, killGraceMs: 5_000, outputCharacters: 4_096, workBounds: subprocessBounds({}),
    // A legacy caller's requested policy cannot authorize a second attempt.
    retries: { retries: 2, backoffMs: 1, sleep: async () => { throw new Error("an intentional stop must never schedule a retry"); } },
  };
  try {
    const running = runCheckoutCommand(root, "cancelled", { cwd: ".", argv: [process.execPath, ENTRY, "cancel-child"], timeoutMs: 30_000 }, runner);
    await Promise.all([ready, receipt]);
    // Production registered its stop listener before the receipt arrived. The
    // later listener acknowledges delivery before measurement is made to fail.
    const stopped = new Promise<void>((resolveStop) => { process.once("SIGTERM", () => resolveStop()); });
    process.kill(process.pid, "SIGTERM");
    await stopped;
    faultPending = true;
    assert.ok(deliver);
    try { deliver(); } finally { writeFileSync(join(root, "release"), "after guarded receipt", { mode: 0o600 }); }
    const outcome = await running;
    assert.deepEqual([measurementFaults, terms], [1, 1], "one measurement fault and exactly one native TERM (a second escalates)");
    assert.deepEqual(policy.processFaultCounts(), { guardedCallbackFaults: 1, unhandledRejections: 0, uncaughtExceptions: 0 });
    assert.match(policy.lastProcessFault(), /^callback fault in process\.supervised-run\.receipt: /u);
    return outcome;
  } finally {
    watcher.close(); restore?.(); childProcess.spawn = originalSpawn; syncBuiltinESMExports();
    writeFileSync(join(root, "cancellation-workflow-events.json"), JSON.stringify(sink.events), { mode: 0o600, flag: "wx" });
    resetDebugSystem();
  }
}

/** Drive real native interruption without interrupting the test worker. */
export async function runCancelledCheckoutScenario(root: string): Promise<CheckoutStep> {
  const [{ parseJsonExact }, { parseHarnessCommandResult }, { ensureTestProcessSupervisor }] = await Promise.all([
    import("../../src/kernel/json-integrity.ts"), import("../../src/workflow/command-result.ts"), import("../../guardian/build.ts"),
  ]);
  fixtureRoot(root);
  const { NODE_TEST_CONTEXT: _context, NODE_OPTIONS: _options, NODE_COMPILE_CACHE: _cache, ...environment } = process.env;
  const child = spawnSync(process.execPath, [ENTRY, "cancel-driver", ensureTestProcessSupervisor()], {
    cwd: root, env: environment, encoding: "utf8", timeout: 20_000,
    stdio: ["ignore", "pipe", "pipe", "pipe"],
  });
  if (child.stdout) process.stdout.write(child.stdout);
  if (child.stderr) process.stderr.write(child.stderr);
  const diagnostics = join(root, "cancellation-workflow-events.json");
  if (existsSync(diagnostics)) process.stdout.write(`[fixture workflow events] ${readFileSync(diagnostics, "utf8")}\n`);
  assert.equal(child.error, undefined, child.error?.message);
  const { PROCESS_FAULT_EXIT_CODE } = await import("../../src/process/fault-policy.ts");
  assert.equal(child.status, PROCESS_FAULT_EXIT_CODE, child.stderr);
  assert.equal(readFileSync(join(root, "physical-attempts"), "utf8"), "x");
  assert.equal(readFileSync(join(root, "stopped-gracefully"), "utf8"), "yes");
  assert.equal(existsSync(join(root, "cancel-fallback")), false, "the fixture safety timer never settles the regression");
  const bytes = child.output[3];
  assert.ok(typeof bytes === "string" && bytes.length > 0);
  const parsed = parseJsonExact(bytes);
  assert.ok(parsed !== undefined);
  const report = parseHarnessCommandResult(parsed.value);
  assert.equal(report.command, REPORT);
  assert.equal(report.status, "pass", "fixture completion does not change its failed native command");
  // This result is consumed only by this closed fixture's typed writer/reader.
  return report.result as CheckoutStep;
}

async function main(): Promise<void> {
  const mode = process.argv[2];
  assert.ok(["environmental", "failed", "ceiling-once", "hangs", "cancel-child", "cancel-driver"].includes(mode ?? ""));
  fixtureRoot(process.cwd());
  if (mode === "cancel-driver") {
    const supervisor = process.argv[3];
    assert.ok(supervisor !== undefined);
    const outcome = await cancelledDriver(supervisor);
    const { wrapResult } = await import("../../src/workflow/command-result.ts");
    writeSync(3, JSON.stringify(wrapResult(REPORT, outcome, { status: "pass" })));
    return;
  }
  if (mode === "cancel-child") {
    let term = false;
    const finish = () => {
      if (!term || !existsSync("release")) return;
      watcher.close(); clearTimeout(fallback); process.exitCode = 0;
    };
    process.on("SIGTERM", () => { term = true; writeFileSync("stopped-gracefully", "yes", { mode: 0o600 }); finish(); });
    const watcher = watch(process.cwd(), finish);
    const fallback = setTimeout(() => { watcher.close(); writeFileSync("cancel-fallback", "yes", { mode: 0o600 }); process.exitCode = 73; }, 5_000);
    appendFileSync("physical-attempts", "x", { mode: 0o600 });
    writeSync(2, "npm error code ECONNRESET\n");
    writeFileSync("ready", "yes", { mode: 0o600 });
    return;
  }
  const count = Number(existsSync("n") ? readFileSync("n", "utf8") : "0") + 1;
  writeFileSync("n", String(count), { mode: 0o600 });
  if (mode === "failed") { appendFileSync("f", "x", { mode: 0o600 }); process.exitCode = 2; return; }
  if (mode === "environmental" && count === 1) { console.error("npm error code ECONNRESET"); process.exitCode = 1; return; }
  if (mode === "hangs" || (mode === "ceiling-once" && count === 1)) setTimeout(() => {}, 60_000);
}

if (process.argv[1] === ENTRY) await main();
