import assert from "node:assert/strict";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { ensureTestProcessSupervisor } from "../../guardian/build.ts";
import { canonicalHash, canonicalJson, sha256 } from "../../src/kernel/integrity.ts";
import { schemaId } from "../../src/kernel/product-identity.ts";
import { withAdmittedNodeRuntime, configuredRuntimeAdmission } from "../../src/runtime/admitted-node-runtime.ts";
import { abortableDelay } from "../../src/shared/abort-signals.ts";
import { runCheckoutCommand, type CheckoutCommand } from "../../src/workflow/checkout-setup.ts";
import { gateKeyDocument } from "../../src/workflow/gates/key.ts";
import type { TargetBaselineIdentity } from "../../src/workflow/target-baseline-acquisition.ts";
import { createWorkspaceManager, type WorkspaceCommands } from "../../src/workflow/workspace-manager.ts";
import { commitFile, commitTrackerBoard, fakeForgeFactory, initTempRepo, makeGitPort, makeTestConfig, mkWorkspaceTempDir, rawGit, testRepository, TEST_INTEGRATOR_IDENTITY, TEST_TIMEOUTS } from "./workspace-test-support.ts";

const HISTORY = new URL("../../src/shared/run-history.ts", import.meta.url).href;
const SUPERVISED = new URL("../../src/process/supervised-run.ts", import.meta.url).href;
const SETUP = new URL("../../src/workflow/checkout-setup.ts", import.meta.url).href;
const SUPERVISOR = ensureTestProcessSupervisor();

/**
 * Real native commands and workspace lifecycle, with explicitly synthetic
 * numeric ledger readings and controlled identity facts. This tests joining
 * and qualification contracts; it measures no Engine suite or CPU budget.
 */
function probeSource(): string {
  return [
    'import { join } from "node:path";',
    `import { appendJudgedRun, finalizeQualifiedRun, qualificationInvocation, qualificationTerminal, suiteLedgerPaths } from ${JSON.stringify(HISTORY)};`,
    `import { superviseCommand } from ${JSON.stringify(SUPERVISED)};`,
    `import { checkoutCommandEnvironment } from ${JSON.stringify(SETUP)};`,
    'const [tree, target, counters, mode] = process.argv.slice(2);',
    'const role = tree === target ? "target" : "candidate";',
    'const failed = role === "target" && mode === "failed";',
    'const program = [',
    '  \'import { appendFileSync, existsSync } from "node:fs";\',',
    '  \'import { setTimeout } from "node:timers/promises";\',',
    '  `appendFileSync(${JSON.stringify(join(counters, role))}, "one execution\\\\n");`,',
    '  role === "target" ? `while (!existsSync(${JSON.stringify(join(counters, "release-target"))})) await setTimeout(10);` : "",',
    '  \'console.log("the same native probe output");\',',
    '  failed ? "process.exitCode = 1;" : "",',
    '].join("\\n");',
    'let output = "";',
    `const terminal = await superviseCommand({ supervisor: ${JSON.stringify(SUPERVISOR)}, command: process.execPath, args: ["--input-type=module", "-e", program], cwd: process.cwd(),`,
    '  env: checkoutCommandEnvironment(process.env), hardCeilingMs: 30000, killGraceMs: 1000, onStdout: bytes => { output += bytes.toString(); }, onStderr: bytes => process.stderr.write(bytes) });',
    'const invocationId = qualificationInvocation(process.env);',
    'const ledger = join(process.cwd(), suiteLedgerPaths("engine").engine);',
    'if (!(role === "target" && mode === "missing-row")) {',
    'appendJudgedRun({ timestamp: new Date().toISOString(), treeId: tree, wallClockMs: terminal.elapsedMs, cpuMsPerTestFile: 1, testModuleCount: 1, failures: failed ? ["fixture-target.test.ts > controlled target failure"] : [],',
    '  qualification: { schemaVersion: 1, invocationId, treeId: tree, producer: "engine", producerComplete: !(role === "target" && mode === "incomplete"), outcomes: [{ gate: "native-fixture-producer", kind: "pass", message: "deterministic qualification-row fixture; no suite budget measurement" }, ...(role === "target" && mode === "unjudged" ? [{ gate: "controlled-fixture-budget", kind: "not-judged", message: "explicitly synthetic unjudged control" }] : [])] } }, ledger);',
    'finalizeQualifiedRun(ledger, invocationId, tree, qualificationTerminal(invocationId, tree, terminal));',
    '}',
    'process.stdout.write(output);',
    'process.exitCode = terminal.exitCode;',
  ].join("\n");
}

function regenerateSource(): string {
  return [
    'const [tree, target, _counters, mode, label] = process.argv.slice(2);',
    'console.log("native regenerate fixture");',
    'if (tree === target && mode === "regen-failed" && label === "right") process.exitCode = 1;',
  ].join("\n");
}

type IdentityRequest = Readonly<{
  checkoutRoot: string; targetTip: string; targetTree: string; ledger: "engine" | "web"; commandName: string;
  commands: readonly Readonly<{ name: string; command: CheckoutCommand }>[];
  regenerate: readonly Readonly<{ name: string; command: CheckoutCommand }>[];
}>;
type ProbeCommands = WorkspaceCommands & Readonly<{
  targetBaselineIdentity?: (request: IdentityRequest) => Promise<Readonly<{ identity: TargetBaselineIdentity; timeoutMs: number; pollIntervalMs: number; signal: AbortSignal }> | undefined>;
}>;

function lines(path: string): number {
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).length : 0;
}

async function until(predicate: () => boolean): Promise<void> {
  const end = Date.now() + 30_000;
  while (!predicate()) {
    assert.ok(Date.now() < end, "the native manager fixture did not reach its barrier");
    await abortableDelay(10);
  }
}

async function scenario(mode: "compatible" | "absent" | "mismatch" | "ineligible" | "failed" | "unjudged" | "incomplete" | "missing-row" | "regen-failed" | "cancel-observer") {
  const { root } = initTempRepo(`baseline-manager-${mode}`);
  const counters = mkWorkspaceTempDir(`baseline-manager-counters-${mode}`);
  for (const [path, bytes] of Object.entries({ ".nvmrc": "24.20.0\n", "package-lock.json": "{}\n", "engine/package-lock.json": "{}\n", "engine/bridlewise.config.json": "{}\n", "baseline-probe.mjs": probeSource(), "regenerate-probe.mjs": regenerateSource() })) {
    commitFile(root, path, bytes);
  }
  commitTrackerBoard(root, []);
  const targetTree = rawGit(root, ["rev-parse", "HEAD^{tree}"]);
  const git = makeGitPort();
  const progress: string[] = [];
  const identityRequests: string[] = [];
  const signals = new Map<string, AbortController>();
  const suite = { cwd: ".", argv: [process.execPath, "baseline-probe.mjs"], timeoutMs: 60_000, ledger: "engine" as const };
  const config = makeTestConfig(mkWorkspaceTempDir(`baseline-manager-worktrees-${mode}`), {
    commands: { suite, regenerate: { cwd: ".", argv: [process.execPath, "regenerate-probe.mjs"], timeoutMs: 60_000 } },
    phases: { setup: [], validate: [], regenerate: ["regenerate"], merge: ["suite"] },
  });
  const capability: NonNullable<ProbeCommands["targetBaselineIdentity"]> = async (request) => {
    const controller = new AbortController();
    signals.set(request.checkoutRoot, controller);
    const identity: TargetBaselineIdentity = {
      gate: gateKeyDocument({ treeId: request.targetTree, catalogueVersion: schemaId("gate-catalogue", 1),
        catalogueDigest: canonicalHash({ commands: request.commands, regenerate: request.regenerate }),
        read: (path) => git.blobAt(root, request.targetTip, path, TEST_TIMEOUTS.inspectMs),
        node: process.version, runnerImage: "local", runnerClass: "controlled-native-fixture",
        probes: { cpuModel: "controlled fixture fact", cgroupV2: true, landlock: false, userNamespaces: true, cpuCounters: true } }),
      ledger: request.ledger,
      execution: { controllerTree: targetTree, effectiveConfig: canonicalHash(config),
        expandedCommandPlan: canonicalHash({ declared: request.commands, resolvedTreeArgument: request.targetTree, targetArgument: targetTree, counters }),
        runtime: sha256("controlled native fixture runtime"), environment: sha256("controlled fixture environment"),
        dependencies: sha256(probeSource()), localExecutionDomain: sha256(counters), measurementPolicy: sha256("synthetic numeric fixture; no budget measurement") },
    };
    const selected = mode === "mismatch" ? { ...identity, execution: { ...identity.execution, measurementPolicy: sha256(request.checkoutRoot) } } : identity;
    if (mode === "ineligible") {
      const { dependencies: _omitted, ...incomplete } = selected.execution;
      return { identity: { ...selected, execution: incomplete } as TargetBaselineIdentity, timeoutMs: 30_000, pollIntervalMs: 10, signal: controller.signal };
    }
    return { identity: selected, timeoutMs: 30_000, pollIntervalMs: 10, signal: controller.signal };
  };
  const commands = (label: string): ProbeCommands => ({
    ...(mode === "absent" ? {} : { targetBaselineIdentity: async (request: IdentityRequest) => { identityRequests.push(label); return capability(request); } }),
    run: async (cwd, name, command) => runCheckoutCommand(cwd, name,
      { ...command, argv: [...command.argv, git.revParse(cwd, "HEAD^{tree}", TEST_TIMEOUTS.inspectMs), targetTree, counters, mode, label] },
      { supervisor: SUPERVISOR, killGraceMs: 1_000, outputCharacters: 4_096, retries: { retries: 0, backoffMs: 0 } }),
  });
  const createManager = (label: string) => createWorkspaceManager({ checkoutRoot: root, engineRelative: "engine", config, git, repository: testRepository,
    forge: fakeForgeFactory, commands: commands(label), timeouts: TEST_TIMEOUTS, identity: TEST_INTEGRATOR_IDENTITY, timeline: null,
    onProgress: (line) => { progress.push(`${label}: ${line}`); } });
  const leftManager = createManager("left");
  const left = await leftManager.create({ agentName: "left", mode: "feature", writeSet: ["src/left.ts"] });
  const rightManager = createManager("right");
  const right = await rightManager.create({ agentName: "right", mode: "feature", writeSet: ["src/right.ts"] });
  commitFile(left.lease.worktreePath, "src/left.ts", "export const left = 1;\n");
  commitFile(right.lease.worktreePath, "src/right.ts", "export const right = 1;\n");
  // Attach rejection handling as each operation starts, including before a barrier.
  const endings = [Promise.allSettled([leftManager.validate(left.workspaceId, { full: true })]).then(([ending]) => ending!)];
  let leftFinished = false;
  void endings[0]!.then(() => { leftFinished = true; });
  let ended: Awaited<(typeof endings)[number]>[] = [];
  let cancellationReason: Error | undefined;
  try {
    await until(() => lines(join(counters, "target")) === 1 || leftFinished);
    assert.equal(lines(join(counters, "target")), 1, "the producer ended before reaching the native target barrier");
    const rightEnding = Promise.allSettled([rightManager.validate(right.workspaceId, { full: true })]).then(([ending]) => ending!);
    endings.push(rightEnding);
    let rightFinished = false;
    void rightEnding.then(() => { rightFinished = true; });
    const observing = (): boolean => progress.some((line) => line.startsWith("right:") && line.includes("observer waiting"));
    await until(() => lines(join(counters, "target")) >= 2 || observing() || rightFinished);
    if (mode === "cancel-observer") {
      assert.ok(observing(), "cancellation must interrupt an enrolled observer");
      const signalOwner = signals.get(right.lease.worktreePath);
      assert.ok(signalOwner, "the observing runner supplied no signal");
      cancellationReason = new Error("cancel only the observing request");
      signalOwner.abort(cancellationReason);
    }
  } finally {
    writeFileSync(join(counters, "release-target"), "release\n");
    ended = await Promise.all(endings);
  }
  if (mode === "cancel-observer") {
    assert.ok(cancellationReason, "the enrolled observer was never cancelled");
    const observerEnding = ended[1];
    assert.ok(observerEnding?.status === "rejected", "the enrolled observer did not reject");
    assert.equal(observerEnding.reason, cancellationReason, "an unrelated observer failure is not cancellation");
  } else for (const ending of ended) if (ending.status === "rejected") throw ending.reason;
  const reports = ended.flatMap((ending) => ending.status === "fulfilled" ? [ending.value] : []);
  assert.equal(git.symbolicBranch(left.lease.worktreePath, TEST_TIMEOUTS.inspectMs), left.lease.branch);
  assert.equal(git.symbolicBranch(right.lease.worktreePath, TEST_TIMEOUTS.inspectMs), right.lease.branch);
  return { mode, reports, endings: ended.map((ending) => ending.status), identityRequests,
    targets: lines(join(counters, "target")), candidates: lines(join(counters, "candidate")), progress };
}

test("eligible manager requests share one target execution and still execute both candidate qualifications", async (context) =>
  withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
    const result = await scenario("compatible");
    context.diagnostic(canonicalJson({ schemaVersion: "manager-baseline-count/v1", ...result,
      qualification: "native lifecycle with controlled identity and synthetic ledger readings; no real Engine performance or production collector proof" }));
    assert.deepEqual(result.reports.map((report) => report.status), ["pass", "pass"]);
    assert.equal(result.targets, 1, "the existing manager still acquired the target independently for both requests");
    assert.equal(result.candidates, 2, "candidate qualification was reused or skipped");
  }));

for (const mode of ["absent", "mismatch", "ineligible"] as const) {
  test(`manager ${mode} identity retains two original target acquisitions and both candidate qualifications`, async (context) =>
    withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
      const result = await scenario(mode);
      context.diagnostic(canonicalJson({ schemaVersion: "manager-baseline-count/v1", ...result,
        qualification: "native lifecycle control with synthetic ledger readings; no real Engine performance or production collector proof" }));
      assert.deepEqual(result.reports.map((report) => report.status), ["pass", "pass"]);
      assert.equal(result.targets, 2);
      assert.equal(result.candidates, 2);
    }));
}


for (const mode of ["failed", "unjudged", "incomplete", "missing-row"] as const) {
  test(`shared ${mode} target evidence cannot qualify an observing candidate`, async (context) =>
    withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
      const result = await scenario(mode);
      assert.equal(result.targets, 1, "an ineligible shared result triggered another producer");
      assert.equal(result.candidates, 2, "candidate qualification was reused or skipped");
      assert.equal(result.reports[1]!.status, "fail", "the observer acquired no successful exact baseline");
      const suite = result.reports[1]!.gates.find((gate) => gate.gate === "suite");
      assert.ok(suite, "the observing candidate has no suite judgment");
      assert.equal(suite.status, "fail");
      assert.match(suite.message, /^unmeasured:/u);
      const reasons = {
        failed: "shared baseline receipt does not bind this tree, ledger and clean execution",
        unjudged: "shared baseline has non-passing outcomes: controlled-fixture-budget=not-judged",
        incomplete: "shared baseline current producer result census is incomplete",
        "missing-row": "shared baseline receipt does not bind this tree, ledger and clean execution",
      };
      assert.ok(suite.message.endsWith(`: ${reasons[mode]}`), `unexpected ${mode} target refusal: ${suite.message}`);
      context.diagnostic(canonicalJson({ schemaVersion: "manager-baseline-refusal/v1", mode, suite }));
    }));
}

test("a follower with failed local regeneration cannot join another producer", async () =>
  withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
    const result = await scenario("regen-failed");
    assert.deepEqual(result.identityRequests, ["left"], "the failed follower requested a reusable execution identity");
    assert.equal(result.targets, 2, "the failed follower still joined the producer");
    assert.equal(result.candidates, 2, "the legacy independent candidate path changed");
  }));

test("cancelling the observer restores its branch and leaves the producer running", async () =>
  withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
    const result = await scenario("cancel-observer");
    assert.deepEqual(result.endings, ["fulfilled", "rejected"]);
    assert.equal(result.reports[0]!.status, "pass");
    assert.equal(result.targets, 1);
    assert.equal(result.candidates, 1);
  }));
