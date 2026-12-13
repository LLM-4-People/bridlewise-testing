import assert from "node:assert/strict";
import test from "node:test";
import { InputError } from "../../src/kernel/errors.ts";

import {
  afterSuccessfulCommandDependency,
  wrapResult,
  parseHarnessCommandResult,
  type CommandDependencyNative,
  type CommandDependencyPublication,
} from "../../src/workflow/command-result.ts";

const DIRECT: CommandDependencyPublication = { kind: "direct" };
function native(overrides: Partial<CommandDependencyNative> = {}): CommandDependencyNative {
  return {
    ending: "exited", exitCode: 0, status: 0, signal: null,
    outputComplete: true,
    supervision: { timedOut: false, interrupted: false, noOwnedChildren: true },
    ...overrides,
  };
}
function attemptedCalls(
  observed: CommandDependencyNative,
  result: unknown = wrapResult("workspace extend", { action: "extend" }, { status: "pass" }),
  publication: CommandDependencyPublication = DIRECT,
  expectedCode = "command_dependency_native_failed",
): number {
  let calls = 0;
  assert.throws(() => afterSuccessfulCommandDependency(observed, publication, result, "workspace extend", () => { calls += 1; }),
    (error: unknown) => error instanceof InputError && error.code === expectedCode);
  return calls;
}

/** Deliberate missing-guard mutant; this is not the historical caller. */
function uncheckedDependencyContinuation<Result>(
  _native: CommandDependencyNative,
  envelope: unknown,
  use: (result: unknown) => Result,
): Result {
  return use(parseHarnessCommandResult(envelope));
}

test("dependency control: explicit unchecked continuation invokes callback after native1", () => {
  let calls = 0;
  const observed = native({ exitCode: 1, status: 1 });
  const envelope = wrapResult("workspace extend", { action: "extend" }, { status: "pass" });
  uncheckedDependencyContinuation(observed, envelope, () => { calls += 1; });
  assert.equal(observed.exitCode, 1);
  assert.equal(calls, 1);
});

test("dependency: native failure prevents constructing the edit even after printed pass", () => {
  assert.equal(attemptedCalls(native({ exitCode: 1, status: 1 })), 0);
});

test("dependency: semantic refusal prevents the edit despite native zero", () => {
  assert.equal(attemptedCalls(native(), wrapResult("workspace extend", { conflict: { kind: "static-overlap" } }, { status: "fail" }), DIRECT, "command_dependency_refused"), 0);
});

test("dependency: exact native and canonical pass invokes one dependent callback", () => {
  let calls = 0;
  const answer = afterSuccessfulCommandDependency(native(), DIRECT,
    wrapResult("workspace extend", { action: "extend" }, { status: "pass" }),
    "workspace extend", (result) => { calls += 1; return result.command; });
  assert.equal(answer, "workspace extend");
  assert.equal(calls, 1);
});

for (const ending of ["stalled", "ceiling", "stopped", "signal", "unverified", "running"]) {
  test(`dependency: ${ending} is refused before dependent callback`, () => {
    assert.equal(attemptedCalls(native({ ending })), 0);
  });
}

test("dependency: terminating signal and missing status cannot earn success", () => {
  assert.equal(attemptedCalls(native({ signal: "SIGTERM", status: null })), 0);
});

test("dependency: missing native receipt cannot earn success", () => {
  assert.equal(attemptedCalls(native({ supervision: undefined })), 0);
});

test("dependency: timeout prevents callback even after printed pass", () => {
  assert.equal(attemptedCalls(native({ supervision: { timedOut: true, interrupted: false, noOwnedChildren: true } })), 0);
});

test("dependency: interruption prevents callback even after printed pass", () => {
  assert.equal(attemptedCalls(native({ supervision: { timedOut: false, interrupted: true, noOwnedChildren: true } })), 0);
});

test("dependency: retained owned children prevent callback", () => {
  assert.equal(attemptedCalls(native({ supervision: { timedOut: false, interrupted: false, noOwnedChildren: false } })), 0);
});

test("dependency: incomplete output is a native refusal before callback", () => {
  assert.equal(attemptedCalls(native({ outputComplete: false })), 0);
});

test("dependency: malformed canonical envelope prevents callback", () => {
  assert.equal(attemptedCalls(native(), { command: "workspace extend", status: "pass" }, DIRECT, "input_error"), 0);
});

test("dependency: signed wrong command prevents callback", () => {
  assert.equal(attemptedCalls(native(), wrapResult("workspace list", { action: "list" }, { status: "pass" }), DIRECT, "command_dependency_refused"), 0);
});

test("dependency: rejected capture prevents callback despite native pass", () => {
  assert.equal(attemptedCalls(native(), undefined, { kind: "capture", accepted: false, complete: true }, "command_dependency_publication_failed"), 0);
});

test("dependency: incomplete capture publication prevents callback despite native pass", () => {
  assert.equal(attemptedCalls(native(), undefined, { kind: "capture", accepted: true, complete: false }, "command_dependency_publication_failed"), 0);
});

test("dependency: accepted complete capture preserves one successful continuation", () => {
  let calls = 0;
  afterSuccessfulCommandDependency(native(), { kind: "capture", accepted: true, complete: true },
    wrapResult("workspace extend", { action: "extend" }, { status: "pass" }),
    "workspace extend", () => { calls += 1; });
  assert.equal(calls, 1);
});
