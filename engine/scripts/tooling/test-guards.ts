/**
 * THE `node --test` DOOR OF THE ONE-INSTRUMENT LOCK.
 *
 * Acquires the lock in THIS process — the one that outlives the run — then
 * delegates to `node --test` with the arguments it was handed, forwarding
 * the child's exit code exactly.
 *
 * ── WHY A WRAPPER AND NOT `--import` ──────────────────────────────────────
 *
 * Measured on node 24.18: under `--test`, an `--import` module is preloaded
 * in the per-file CHILDREN and never in the supervisor (probe: exactly one
 * load, in the child, with the test file as argv). A lock taken by a child
 * dies with that child's file and refuses its own siblings. The holder must
 * be the process that outlives the whole run, and only a wrapper is that
 * process.
 *
 * ── SIGNALS ───────────────────────────────────────────────────────────────
 *
 * No signal handlers, deliberately: npm runs this script in the terminal's
 * process group, so Ctrl-C reaches the `node --test` child directly and its
 * own teardown runs. If this wrapper is killed outright the lock goes stale
 * and the next runner breaks it by liveness — recovery is automatic, and a
 * handler here would only race the child's.
 *
 * The runner name is derived from the npm lifecycle event rather than
 * hardcoded, so a second `node --test` script routed through this wrapper
 * names itself without an edit here.
 *
 * ── A PRIVATE KEY HOME, LIKE EVERY RUNNER ─────────────────────────────────
 *
 * The run's processes are under test, and a process under test without a
 * key home is refused (`key_home_unset_under_test`): this wrapper arms one
 * (`armTestKeyHome`, the canonical worker's and the vitest config's owner),
 * exported to `node --test` and every file it spawns, removed at exit. Before
 * it did, `npm run test:guards` was red by construction on every guard that
 * opens a timeline or a database, and a targeted `npm run test:unit <file>`
 * refused the same way (L-2026-09-29-targeted-runs-need-a-private-key-home).
 */

import { globSync, statSync } from "node:fs";

import { InputError } from "../../src/kernel/errors.ts";
import { resolve } from "node:path";
import { engineRoot } from "../../src/kernel/engine-root.ts";

import { ensureTestProcessSupervisor } from "../../guardian/build.ts";
import { superviseCommand } from "../../src/process/supervised-run.ts";
import { readTestExecutionConfig } from "../../src/workflow/test-result-collector.ts";

import { engineTestBoundsFrom, engineTestBoundsImport, type EngineTestBounds } from "./engine-test-bounds.ts";
import { enforceTestRunLock, type TestRunLock } from "./test-run-lock.ts";
import { armTestKeyHome } from "../../test/support/test-key-home.ts";
import { bootstrapProcess, isEntryPoint } from "../../src/runtime/cli-debug.ts";

/**
 * The flags node --test takes with NO value, which the door passes as they
 * are. Every other flag must carry its value in the same token
 * (`--name=value`): a value in the NEXT token would otherwise read as a test
 * file to bound while node reads it as the flag's value — and node, left with
 * no file, discovers its whole default set unbounded (`--import ./x.mjs`).
 */
const NODE_TEST_BOOLEAN_FLAGS = new Set(["--test-only", "--test-force-exit", "--test-randomize", "--test-update-snapshots", "--experimental-test-coverage", "--experimental-test-module-mocks", "--experimental-test-snapshots"]);

/**
 * The run the door hands node, EXACTLY: the flags as given, each either a
 * known boolean or `--name=value`, and the test files, absolute — a file as
 * given, or what a glob matches (expanded here, so node receives the very
 * files the door bounds). Refused, typed:
 *  - a flag whose value would sit in the next token (`test_guards_flag_value`);
 *  - a FOLDER: node 24 does not expand one, it reports the folder as a failing
 *    test (`test_guards_folder_argument`);
 *  - a pattern that names no file (`test_guards_pattern_unmatched`);
 *  - a run that names no file at all: node --test would then discover its
 *    whole default set itself, outside the bounds (`test_guards_no_test_file`).
 */
export function doorRun(args: readonly string[], cwd: string): Readonly<{ flags: readonly string[]; files: readonly string[] }> {
  const flags: string[] = [];
  const files = new Set<string>();
  for (const arg of args) {
    if (arg.startsWith("-")) {
      if (!arg.includes("=") && !NODE_TEST_BOOLEAN_FLAGS.has(arg)) {
        throw new InputError(`${arg}: write a flag's value in the same argument (${arg}=<value>); a value in the next argument would be read as a test file here and as the flag's value by node`, "test_guards_flag_value");
      }
      flags.push(arg);
      continue;
    }
    const path = resolve(cwd, arg);
    const facts = statSync(path, { throwIfNoEntry: false });
    if (facts?.isFile() === true) files.add(path);
    else if (facts?.isDirectory() === true) {
      throw new InputError(`${arg} is a folder: node --test does not expand a folder, so name its test files or a glob of them`, "test_guards_folder_argument");
    } else {
      const matched = globSync(arg, { cwd }).map((found) => resolve(cwd, found));
      if (matched.length === 0) throw new InputError(`${arg} names no test file`, "test_guards_pattern_unmatched");
      for (const found of matched) files.add(found);
    }
  }
  if (files.size === 0) {
    throw new InputError(
      "the test door requires an explicit test file or pattern: with none, node --test discovers its whole default set itself, " +
        "outside the suite's bounds (and fails on the non-test .mjs scripts under verification/). " +
        "Name the files, e.g. `test/editor/binary-guard.test.ts`, or a glob of them.",
      "test_guards_no_test_file",
    );
  }
  return { flags, files: [...files].toSorted() };
}

/**
 * The piped reporter adds file progress to TAP, which emits the assertion
 * with the failed test. The default spec reporter
 * defers it until the final summary, which an interrupted run might never emit.
 * Interactive callers and callers configuring their own reporter keep Node's
 * selection. An env or config file can set it too; only Node reads those files.
 */
export function doorNodeArgs(
  bounds: EngineTestBounds,
  door: ReturnType<typeof doorRun>,
  interactive = process.stdout.isTTY === true,
  nodeOptions = process.env.NODE_OPTIONS ?? "",
): readonly string[] {
  // Keep quoted NODE_OPTIONS values together: a preload path can contain spaces
  // and option-looking text. Node accepts quoted fragments and escaped characters.
  const configuresReporter = /^--(?:test-reporter(?:-destination)?|env-file(?:-if-exists)?|experimental-(?:default-)?config-file)(?:=|$)/u;
  const tokens = nodeOptions.match(/(?:[^\s"]|"(?:[^"\\]|\\.)*")+/gu) ?? [];
  const inherited = tokens.map((token) => token.replace(/["\\]/gu, ""));
  const options = [...door.flags, ...inherited].map((flag) => flag.replaceAll("_", "-"));
  const configured = options.some((flag) => configuresReporter.test(flag));
  // Without process isolation, Node does not send trustworthy file-wrapper events.
  // With an explicit isolation option, retain TAP's failure detail on its own.
  const customIsolation = options.some((flag) => /^--(?:experimental-)?test-isolation(?:=|$)/u.test(flag));
  const defaultReporter = customIsolation ? "tap" : new URL("./test-file-events.ts", import.meta.url).href;
  const reporter = interactive || configured ? [] : [`--test-reporter=${defaultReporter}`];
  return ["--experimental-strip-types", engineTestBoundsImport(bounds), "--test", `--test-timeout=${String(bounds.hangBackstopMs)}`, ...reporter, ...door.flags, ...door.files];
}

export async function main(): Promise<void> {
  const runner = `engine ${process.env.npm_lifecycle_event ?? "node --test"}`;
  // THE FILES FIRST, and none is a refusal (`boundedTestFiles`): every file
  // this door runs runs under the suite's bounds, and node --test never
  // discovers files of its own.
  let door: ReturnType<typeof doorRun>;
  try {
    door = doorRun(process.argv.slice(2), process.cwd());
  } catch (error) {
    process.stderr.write(`[test-guards] ${error instanceof Error ? error.message : String(error)}\n`);
    // The process ends by draining (process.exit can deadlock at shutdown: Node #54918, #351).
    process.exitCode = 1;
    return;
  }
  // HEAVY-RUN ADMISSION (src/process/instrument-lock.ts): a run of the
  // configured number of test files or more (the guards: a few hundred) is
  // admitted at once, under its per-run caps, and never waits for another
  // run; a targeted run of fewer is light and records nothing.
  const lock: TestRunLock = enforceTestRunLock(runner, { testFileCount: door.files.length });
  armTestKeyHome();
  // UNDER THE NATIVE SUPERVISOR (adopted into the run this door admitted): a
  // door killed outright leaves its `node --test` stopped with every process
  // it started, and the lock held until that is done — never a run orphaned
  // beside the next holder.
  const root = engineRoot();
  const testExecution = readTestExecutionConfig(root);
  const { engineSuiteWatchdog } = testExecution;
  // THE SUITE'S OWN BOUNDS (engine-test-bounds.ts, the one construction): every
  // test file this door runs is judged by its CPU work against its class and
  // ended only by the hang backstop, exactly as in the suite. A targeted run
  // used to run with neither, so a CPU-class failure could never be seen —
  // nor reproduced through `harness flake reproduce`, which runs here.
  const bounds = { ...engineTestBoundsFrom(testExecution, root), files: door.files };
  // A runner builds the supervisor before its run (make's incremental check); every caller inside the run resolves it.
  const supervisor = ensureTestProcessSupervisor();
  const run = await superviseCommand({
    supervisor,
    command: process.execPath,
    // `--test-timeout` IS the backstop, as the suite's `run({ timeout })` is:
    // node:test arms it per test, and the bounds both require it and refuse any other.
    args: doorNodeArgs(bounds, door),
    hardCeilingMs: engineSuiteWatchdog.hardCeilingMs,
    killGraceMs: engineSuiteWatchdog.killGraceMs,
    onStdout: (chunk) => process.stdout.write(chunk),
    onStderr: (chunk) => process.stderr.write(chunk),
    killOnInterrupt: true,
  });
  // The run's own failure rides along if its run was cut at the memory cap (InstrumentHold.release).
  lock.release(run.ending === "exited" && run.exitCode === 0 ? undefined : `node --test ended ${run.ending}${run.signal === null ? "" : ` (${run.signal})`} with exit code ${String(run.exitCode)}`);
  if (run.ending !== "exited") {
    process.stderr.write(`[test-guards] node --test ended by ${run.ending}${run.signal === null ? "" : ` (${run.signal})`}\n`);
    process.exitCode = 1;
    return;
  }
  process.exitCode = run.exitCode;
}

if (isEntryPoint(import.meta.url)) {
  bootstrapProcess({ role: "cli" });
  await main();
}
