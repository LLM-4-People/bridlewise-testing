import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { ensureTestProcessSupervisor } from "../../guardian/build.ts";
import { canonicalJson, sha256 } from "../../src/kernel/integrity.ts";
import { schemaId } from "../../src/kernel/product-identity.ts";
import { atomicWriteFile } from "../../src/filesystem/atomic-write.ts";
import { withAdmittedNodeRuntime, configuredRuntimeAdmission } from "../../src/runtime/admitted-node-runtime.ts";
import { superviseCommand } from "../../src/process/supervised-run.ts";
import { abortableDelay } from "../../src/shared/abort-signals.ts";
import { commandTerminalOutcome, commandTerminalFacts } from "../../src/shared/run-history.ts";
import { repositoryRegistry } from "../../src/workflow/repository-registry.ts";
import { runCheckoutCommand, checkoutCommandEnvironment } from "../../src/workflow/checkout-setup.ts";
import { acquireTargetBaseline, type TargetBaselineAcquisitionResult, type TargetBaselineIdentity, type TargetBaselineOrigin } from "../../src/workflow/target-baseline-acquisition.ts";
import { gateKeyDocument } from "../../src/workflow/gates/key.ts";
import { createTempDir } from "../support/temp-dir.ts";

const MODULE = new URL("../../src/workflow/target-baseline-acquisition.ts", import.meta.url).href;
const RUNTIME = new URL("../../src/runtime/admitted-node-runtime.ts", import.meta.url).href;
const REGISTRY = new URL("../../src/workflow/repository-registry.ts", import.meta.url).href;
const COMMANDS = new URL("../../src/workflow/checkout-setup.ts", import.meta.url).href;
const SUPERVISOR = new URL("../../guardian/build.ts", import.meta.url).href;
const FILE_LOCK = new URL("../../src/filesystem/file-lock.ts", import.meta.url).href;
const ROOTS = new Set<string>();
test.after(() => { for (const root of ROOTS) rmSync(root, { recursive: true, force: true }); });

function root(): string {
  const path = createTempDir("target-baseline-acquisition-");
  mkdirSync(join(path, ".git"), { mode: 0o700 });
  ROOTS.add(path);
  return path;
}

function origin(name: string): TargetBaselineOrigin {
  return { workspaceId: `baseline-${name}-aaaaaaaaaaaa`, leaseGeneration: 1, leaseNonce: "aaaaaaaaaaaa" };
}

function identity(): TargetBaselineIdentity {
  return {
    gate: gateKeyDocument({ treeId: "1".repeat(40), catalogueVersion: schemaId("gate-catalogue", 1), catalogueDigest: sha256("the actual expanded fixture catalogue"),
      read: (path) => `exact target file: ${path}`, node: process.version, runnerImage: "local", runnerClass: "local-native",
      probes: { cpuModel: "fixture domain", cgroupV2: true, landlock: false, userNamespaces: true, cpuCounters: true } }),
    ledger: "engine",
    execution: { controllerTree: "2".repeat(40), effectiveConfig: sha256("effective config"), expandedCommandPlan: sha256("expanded plan"),
      runtime: sha256("runtime executable, flags and stable admission facts"), environment: sha256("forwarded environment"),
      dependencies: sha256("materialized dependencies"), localExecutionDomain: sha256("same boot, uid and enforced resource domain"), measurementPolicy: sha256("cache, calibration and intervention policy") },
  };
}

function request(path: string, name: string) {
  return { registry: repositoryRegistry(join(path, ".git")), identity: identity(), origin: origin(name), timeoutMs: 30_000, pollIntervalMs: 10 };
}

async function until(predicate: () => boolean): Promise<void> {
  const end = Date.now() + 30_000;
  while (!predicate()) {
    assert.ok(Date.now() < end, "the fixture did not reach its declared barrier");
    await abortableDelay(10);
  }
}

function admitted<T>(operation: () => T): T { return withAdmittedNodeRuntime(configuredRuntimeAdmission(), operation); }

function probeCommand(path: string) {
  const program = [
    'import { appendFileSync, existsSync } from "node:fs";',
    'import { setTimeout } from "node:timers/promises";',
    `appendFileSync(${JSON.stringify(join(path, "executions"))}, "one execution\\n");`,
    `while (!existsSync(${JSON.stringify(join(path, "release"))})) await setTimeout(10);`,
    'console.log("the same baseline output");',
    'process.exitCode = 1;',
  ].join("\n");
  return { cwd: ".", argv: [process.execPath, "--input-type=module", "-e", program], timeoutMs: 60_000, ledger: "engine" as const };
}

async function nativeProbe(path: string) {
  const step = await runCheckoutCommand(path, "baseline-probe", probeCommand(path), {
    supervisor: ensureTestProcessSupervisor(), killGraceMs: 1_000, outputCharacters: 4_096, retries: { retries: 0, backoffMs: 0 },
  });
  assert.ok(step.evidence?.terminal !== undefined);
  assert.equal(commandTerminalOutcome(commandTerminalFacts(step.evidence.terminal), "fixture native command", 1).kind, "pass");
  return step;
}

async function nativeCompletion(path: string) {
  const step = await runCheckoutCommand(path, "native-completion", { cwd: ".", argv: [process.execPath, "-e", "process.exit(0)"], timeoutMs: 30_000 }, {
    supervisor: ensureTestProcessSupervisor(), killGraceMs: 1_000, outputCharacters: 4_096, retries: { retries: 0, backoffMs: 0 },
  });
  assert.equal(step.status, "pass");
  assert.ok(step.evidence?.terminal !== undefined);
  return step.evidence.terminal;
}

async function child(body: string): Promise<{ run: Awaited<ReturnType<typeof superviseCommand>>; value: unknown; stderr: string }> {
  let stdout = "";
  let stderr = "";
  const run = await superviseCommand({ supervisor: ensureTestProcessSupervisor(), command: process.execPath,
    args: ["--input-type=module", "-e", body], cwd: process.cwd(), env: checkoutCommandEnvironment(process.env),
    hardCeilingMs: 90_000, killGraceMs: 1_000, onStdout: (bytes) => { stdout += bytes.toString(); }, onStderr: (bytes) => { stderr += bytes.toString(); } });
  assert.equal(run.ending, "exited", stderr);
  assert.equal(run.outputComplete, true);
  assert.equal(run.supervision?.noOwnedChildren, true);
  return { run, value: run.exitCode === 0 ? JSON.parse(stdout.trim().split("\n").at(-1) ?? "null") : null, stderr };
}

test("two eligible processes observe one native execution; the fixed route executes twice and failed/unjudged facts survive", async (context) => admitted(async () => {
  const path = root();
  writeFileSync(join(path, "release"), "release\n");
  const fixed = await Promise.all([nativeProbe(path), nativeProbe(path)]);
  const fixedExecutions = readFileSync(join(path, "executions"), "utf8").trim().split("\n").length;
  assert.equal(fixedExecutions, 2);
  rmSync(join(path, "executions"));
  rmSync(join(path, "release"));
  const launch = (name: string) => child([
    `import { acquireTargetBaseline } from ${JSON.stringify(MODULE)};`,
    `import { withAdmittedNodeRuntime, configuredRuntimeAdmission } from ${JSON.stringify(RUNTIME)};`,
    `import { repositoryRegistry } from ${JSON.stringify(REGISTRY)};`,
    `import { runCheckoutCommand } from ${JSON.stringify(COMMANDS)};`,
    `import { ensureTestProcessSupervisor } from ${JSON.stringify(SUPERVISOR)};`,
    'import fs, { writeFileSync } from "node:fs";',
    'import { syncBuiltinESMExports } from "node:module";',
    'const link = fs.linkSync;',
    'fs.linkSync = (...args) => {',
    `  if (${JSON.stringify(name)} === "observer" && String(args[1]).includes("/target-baseline-state.") && fs.existsSync(${JSON.stringify(join(path, "terminal-published"))})) fs.writeFileSync(${JSON.stringify(join(path, "observer-state-attempt"))}, "attempted\\n");`,
    '  const result = link(...args);',
    '  if (String(args[1]).endsWith("/terminal.json")) {',
    `    fs.writeFileSync(${JSON.stringify(join(path, "terminal-published"))}, "two-link publication\\n");`,
    `    while (!fs.existsSync(${JSON.stringify(join(path, "finish-publication"))})) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);`,
    '  }',
    '  return result;',
    '};',
    'syncBuiltinESMExports();',
  ].concat([
    `const result = await withAdmittedNodeRuntime(configuredRuntimeAdmission(), () => acquireTargetBaseline({`,
    `  registry: repositoryRegistry(${JSON.stringify(join(path, ".git"))}), identity: ${canonicalJson(identity())}, origin: ${canonicalJson(origin(name))}, timeoutMs: 30000, pollIntervalMs: 10,`,
    `  onProgress: (event) => { if (event.state === "waiting") writeFileSync(${JSON.stringify(join(path, `${name}-waiting`))}, "waiting\\n"); },`,
    `  produce: async () => {`,
    `    const step = await runCheckoutCommand(${JSON.stringify(path)}, "baseline-probe", ${canonicalJson(probeCommand(path))}, { supervisor: ensureTestProcessSupervisor(), killGraceMs: 1000, outputCharacters: 4096, retries: { retries: 0, backoffMs: 0 } });`,
    '    return { receipt: { command: step, budget: { kind: "not-judged", reason: "a deterministic command probe measures no suite budget" } }, terminal: step.evidence?.terminal };',
    '  },',
    '}));',
    'console.log(JSON.stringify(result));',
  ]).join("\n"));
  const leader = launch("leader");
  await until(() => existsSync(join(path, "executions")));
  const observer = launch("observer");
  await until(() => existsSync(join(path, "observer-waiting")));
  writeFileSync(join(path, "release"), "release\n");
  await until(() => existsSync(join(path, "terminal-published")) && existsSync(join(path, "observer-state-attempt")));
  writeFileSync(join(path, "finish-publication"), "finish\n");
  const results = await Promise.all([leader, observer]);
  assert.deepEqual(results.map((entry) => entry.run.exitCode), [0, 0], results.map((entry) => entry.stderr).join("\n"));
  const values = results.map((entry) => entry.value as Extract<TargetBaselineAcquisitionResult, { kind: "recorded" }>);
  assert.deepEqual(values.map((value) => value.kind), ["recorded", "recorded"]);
  assert.deepEqual(values.map((value) => value.role), ["producer", "observer"]);
  assert.equal(readFileSync(join(path, "executions"), "utf8"), "one execution\n");
  assert.equal(values[0]!.receiptSha256, values[1]!.receiptSha256);
  assert.deepEqual(values[0]!.receipt, values[1]!.receipt);
  assert.ok(values.every((value) => value.settled));
  const receipt = (values[0]!.receipt as { result: { command: Awaited<ReturnType<typeof nativeProbe>>; budget: { kind: string } } }).result;
  assert.equal(receipt.command.status, "fail");
  assert.equal(receipt.budget.kind, "not-judged");
  assert.deepEqual(receipt.command.evidence?.argv, fixed[0]!.evidence?.argv);
  assert.equal(receipt.command.details[0], fixed[0]!.details[0]);
  assert.equal(receipt.command.evidence?.attempts, 1);
  context.diagnostic(canonicalJson({ schemaVersion: "target-baseline-count-comparison/v1",
    fixed: { requests: fixed.length, executions: fixedExecutions, invocationIds: fixed.map((step) => step.evidence?.invocationId ?? null), statuses: fixed.map((step) => step.status) },
    shared: { requests: values.length, executions: readFileSync(join(path, "executions"), "utf8").trim().split("\n").length,
      roles: values.map((value) => value.role), receiptSha256: values.map((value) => value.receiptSha256), settled: values.map((value) => value.settled),
      receipt: values[0]!.receipt,
      invocationId: receipt.command.evidence?.invocationId ?? null, status: receipt.command.status, budget: receipt.budget.kind,
      attempts: receipt.command.evidence?.attempts ?? null, argvSha256: sha256(canonicalJson(receipt.command.evidence?.argv)), outputSha256: sha256(receipt.command.details[0] ?? "") },
    qualification: "deterministic native command execution count only; no Engine-suite performance, quality or budget measurement" }));
}));

test("missing execution facts cause no registration or execution; every local identity dimension separates attempts", async () => admitted(async () => {
  const path = root();
  let executions = 0;
  const missing = await acquireTargetBaseline({ ...request(path, "missing"), identity: undefined, produce: async () => { executions += 1; return { receipt: {}, terminal: undefined }; } });
  assert.deepEqual(missing, { kind: "ineligible", reason: "execution-identity-unavailable" });
  assert.equal(existsSync(join(path, ".git", "bridlewise")), false);
  const original = identity();
  for (const field of Object.keys(original.execution)) {
    const { [field as keyof typeof original.execution]: _omitted, ...rest } = original.execution;
    const partial = { ...original, execution: rest } as TargetBaselineIdentity;
    const result = await acquireTargetBaseline({ ...request(path, "partial"), identity: partial, produce: async () => assert.fail(`missing ${field} still executed`) });
    assert.equal(result.kind, "ineligible", field);
  }
  const cases = [original, { ...original, ledger: "web" as const }, ...Object.keys(original.execution).map((field) => ({ ...original, execution: { ...original.execution, [field]: field === "controllerTree" ? "3".repeat(40) : sha256(`different ${field}`) } }))];
  const keys = new Set<string>();
  for (const [index, subject] of cases.entries()) {
    const result = await acquireTargetBaseline({ ...request(path, `case${index}`), identity: subject, produce: async () => ({ receipt: { execution: ++executions }, terminal: undefined }) });
    assert.equal(result.kind, "recorded");
    if (result.kind === "recorded") { assert.equal(result.role, "producer"); keys.add(result.key); }
  }
  assert.equal(executions, cases.length);
  assert.equal(keys.size, cases.length);
}));

test("an unsettled producer exception remains unavailable and cannot authorize a replacement", async () => admitted(async () => {
  const path = root();
  let executions = 0;
  const producer = await acquireTargetBaseline({ ...request(path, "failed"), produce: async () => { executions += 1; throw new Error("original producer failure"); } });
  const observer = await acquireTargetBaseline({ ...request(path, "observer"), produce: async () => { executions += 1; return { receipt: { synthetic: "pass" }, terminal: undefined }; } });
  assert.equal(producer.kind, "unavailable");
  assert.equal(observer.kind, "unavailable");
  if (observer.kind === "unavailable") assert.equal(observer.reason, "prior-unsettled");
  assert.equal(executions, 1);
}));

test("cancelling an observer leaves its producer running and does not alter the receipt", async () => admitted(async () => {
  const path = root();
  let release!: () => void;
  let observed!: () => void;
  const waiting = new Promise<void>((resolve) => { observed = resolve; });
  const barrier = new Promise<void>((resolve) => { release = resolve; });
  const producer = acquireTargetBaseline({ ...request(path, "leader"), produce: async () => { await barrier; return { receipt: { outcome: "failed", budget: "not-judged" }, terminal: await nativeCompletion(path) }; } });
  const cancellation = new AbortController();
  const reason = new Error("cancel this observer only");
  const observer = acquireTargetBaseline({ ...request(path, "observer"), signal: cancellation.signal, onProgress: (event) => { if (event.state === "waiting") observed(); }, produce: async () => assert.fail("an observer executed") });
  await waiting;
  cancellation.abort(reason);
  await assert.rejects(observer, (error) => error === reason);
  release();
  const result = await producer;
  assert.equal(result.kind, "recorded");
  if (result.kind === "recorded") assert.equal(result.settled, true);
}));

test("a fresh request after native completion produces its own attempt rather than reusing a completed result", async () => admitted(async () => {
  const path = root();
  let executions = 0;
  const produce = async () => ({ receipt: { executions: ++executions }, terminal: await nativeCompletion(path) });
  const first = await acquireTargetBaseline({ ...request(path, "first"), produce });
  const second = await acquireTargetBaseline({ ...request(path, "second"), produce });
  assert.equal(executions, 2);
  assert.equal(first.kind, "recorded");
  assert.equal(second.kind, "recorded");
  if (first.kind === "recorded" && second.kind === "recorded") {
    assert.equal(first.role, "producer");
    assert.equal(second.role, "producer");
    assert.notEqual(first.origin.workspaceId, second.origin.workspaceId);
    assert.notEqual(first.receiptSha256, second.receiptSha256);
  }
}));

test("producer cancellation seals unavailable state and propagates the original caller reason", async () => admitted(async () => {
  const path = root();
  const cancellation = new AbortController();
  const reason = new Error("cancel this producer");
  await assert.rejects(acquireTargetBaseline({ ...request(path, "cancelled"), signal: cancellation.signal, produce: async () => {
    cancellation.abort(reason);
    throw reason;
  } }), (error) => error === reason);
  const later = await acquireTargetBaseline({ ...request(path, "later"), produce: async () => assert.fail("an unresolved cancelled producer was replaced") });
  assert.equal(later.kind, "unavailable");
}));

test("an observer can cancel while a different process holds the short publication lock", async () => admitted(async () => {
  const path = root();
  const completed = await acquireTargetBaseline({ ...request(path, "first"), produce: async () => ({ receipt: { measured: true }, terminal: await nativeCompletion(path) }) });
  assert.equal(completed.kind, "recorded");
  if (completed.kind !== "recorded") return;
  const lockPath = join(path, ".git", "bridlewise", "locks", `target-baseline-state.${completed.key}.lock`);
  const holder = child([
    `import { acquireFileLock } from ${JSON.stringify(FILE_LOCK)};`,
    'import { writeFileSync, existsSync } from "node:fs";',
    'import { setTimeout } from "node:timers/promises";',
    `const lock = await acquireFileLock(${JSON.stringify(lockPath)}, () => new Error("fixture lock timeout"));`,
    `writeFileSync(${JSON.stringify(join(path, "state-held"))}, "held\\n");`,
    `while (!existsSync(${JSON.stringify(join(path, "release-state"))})) await setTimeout(10);`,
    'lock.release();',
    'console.log(JSON.stringify({ released: true }));',
  ].join("\n"));
  try {
    await until(() => existsSync(join(path, "state-held")));
    const cancellation = new AbortController();
    const reason = new Error("cancel while the publication lock is held");
    const pending = acquireTargetBaseline({ ...request(path, "observer"), timeoutMs: 1_000, signal: cancellation.signal,
      produce: async () => assert.fail("a cancelled observer executed") });
    cancellation.abort(reason);
    await assert.rejects(pending, (error) => error === reason);
    assert.equal(existsSync(join(path, "release-state")), false, "cancellation required the other owner to release");
  } finally { writeFileSync(join(path, "release-state"), "release\n"); await holder; }
}));

test("a live adopted process prevents retirement even beside another command's clean terminal", async () => admitted(async () => {
  const path = root();
  const running = child([
    'import { writeFileSync, existsSync } from "node:fs";',
    'import { setTimeout } from "node:timers/promises";',
    `writeFileSync(${JSON.stringify(join(path, "adopted-pid"))}, String(process.pid));`,
    `while (!existsSync(${JSON.stringify(join(path, "release-adopted"))})) await setTimeout(10);`,
    'console.log(JSON.stringify({ done: true }));',
  ].join("\n"));
  try {
    await until(() => existsSync(join(path, "adopted-pid")));
    const pid = Number(readFileSync(join(path, "adopted-pid"), "utf8"));
    const result = await acquireTargetBaseline({ ...request(path, "adopting"), produce: async (hold) => {
      hold.adopt(pid);
      return { receipt: { command: "another command completed; adopted work remains" }, terminal: await nativeCompletion(path) };
    } });
    assert.equal(result.kind, "recorded");
    if (result.kind === "recorded") assert.equal(result.settled, false);
    const later = await acquireTargetBaseline({ ...request(path, "later"), produce: async () => assert.fail("live adopted work was replaced") });
    assert.equal(later.kind, "unavailable");
    if (later.kind === "unavailable") assert.equal(later.reason, "prior-unsettled");
  } finally { writeFileSync(join(path, "release-adopted"), "release\n"); await running; }
}));

test("a mismatched immutable terminal binding refuses before another execution", async () => admitted(async () => {
  const path = root();
  const result = await acquireTargetBaseline({ ...request(path, "first"), produce: async () => ({ receipt: { result: "failed" }, terminal: await nativeCompletion(path) }) });
  assert.equal(result.kind, "recorded");
  const base = join(path, ".git", "bridlewise", "workspaces-v5", "target-baseline-acquisitions-v1");
  const key = readdirSync(base).find((entry) => /^[0-9a-f]{64}$/u.test(entry));
  assert.ok(key !== undefined);
  const head = JSON.parse(readFileSync(join(base, key, "active.json"), "utf8")) as { nonce: string };
  const terminalPath = join(base, key, "attempts", head.nonce, "terminal.json");
  const terminal = JSON.parse(readFileSync(terminalPath, "utf8")) as Record<string, unknown>;
  assert.equal(atomicWriteFile(terminalPath, `${canonicalJson({ ...terminal, nonce: "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb" })}\n`).success, true);
  await assert.rejects(acquireTargetBaseline({ ...request(path, "later"), produce: async () => assert.fail("a mismatched terminal authorized execution") }), { code: "baseline_acquisition_terminal_mismatch" });
}));

test("a dead registered producer is unavailable and never authorizes a replacement", async () => admitted(async () => {
  const path = root();
  const leader = await child([
    `import { acquireTargetBaseline } from ${JSON.stringify(MODULE)};`,
    `import { withAdmittedNodeRuntime, configuredRuntimeAdmission } from ${JSON.stringify(RUNTIME)};`,
    `import { repositoryRegistry } from ${JSON.stringify(REGISTRY)};`,
    `await withAdmittedNodeRuntime(configuredRuntimeAdmission(), () => acquireTargetBaseline({`,
    `  registry: repositoryRegistry(${JSON.stringify(join(path, ".git"))}), identity: ${canonicalJson(identity())}, origin: ${canonicalJson(origin("dead"))}, timeoutMs: 30000, pollIntervalMs: 10,`,
    '  produce: async () => process.exit(19),',
    '}));',
  ].join("\n"));
  assert.equal(leader.run.exitCode, 19);
  const result = await acquireTargetBaseline({ ...request(path, "observer"), produce: async () => assert.fail("a dead producer was replaced") });
  assert.equal(result.kind, "unavailable");
  if (result.kind === "unavailable") assert.equal(result.reason, "producer-lost");
}));
