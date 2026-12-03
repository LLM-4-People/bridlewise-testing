import samples from "./markup-samples.json" with { type: "json" };
import assert from "node:assert/strict";
import test from "node:test";

import { codeWritingSpans, parseWritingCode } from "../../../scripts/verification/writing-code.ts";
import { findingsForSpans, writingMatcher } from "../../../../shared/writing/policy.ts";

// The existing controls retain their text/line/kind scope. New controls below
// exercise the actual flow metadata and verbatim whitespace through the judge.
function withoutJsxFlowMetadata(...args: Parameters<typeof codeWritingSpans>) {
  return codeWritingSpans(...args).filter((span) => !span.opaque && span.text.trim() !== "").map(({ unit, sentenceStart, ...span }) => ({
    ...span, text: span.text.trim(),
    ...(unit?.startsWith("code-jsx:") ? {} : sentenceStart ? { sentenceStart: true as const } : {}),
  }));
}


test("strict source parsing supports JS, TS, JSX, TSX and declarations", () => {
  for (const [path, source] of [
    ["module.mjs", "export const value = await Promise.resolve(1);"],
    ["script.cjs", "module.exports = 1;"],
    ["types.mts", "export const value: number = 1 satisfies number;"],
    ["types.cts", "const value: number = 1; export = value;"],
    ["types.d.ts", "declare module 'fixture' { export const value: number; }"],
    ["view.jsx", "const view = <h1>Current status</h1>;"],
    ["view.tsx", "const view: JSX.Element = <h1>Current status</h1>;"],
  ]) assert.ok(parseWritingCode(path!, source!));
  assert.throws(() => parseWritingCode("broken.ts", "const value: = ;"));
  assert.throws(() => parseWritingCode("generic.ts", "const value = <h1>Current status</h1>;"));
});

test("Recognizes import-bound test report titles", () => {
  const source = [
    'import report, { test as scenario, it as example, describe as group, suite as cases } from "node:test";',
    'import * as specs from "node:test";',
    'report("Default — report", () => {});',
    'scenario("Alias — report", { skip: "Fixture — reason" }, () => { const values = ["Fixture — case"]; });',
    'example.skip("Example — report", () => {});',
    'group("Group — report", () => {});',
    'cases.only("Suite — report", () => {});',
    'specs.test.todo("Namespace — report", () => {});',
    'specs["describe"]("Computed — report", () => {});',
    'specs.run({ testNamePatterns: ["Fixture — selector"] });',
    'specs[selector]("Fixture — dynamic selector", () => {});',
  ].join("\n");
  const parts = codeWritingSpans("engine/test/report.test.ts", source);
  assert.deepEqual(parts.filter((part) => !part.opaque).map((part) => part.text), [
    "Default — report", "Alias — report", "Example — report", "Group — report", "Suite — report", "Namespace — report", "Computed — report",
  ]);
  assert.ok(parts.every((part) => part.kind === "label" && part.decoded));
});

test("Keeps report template values opaque at physical source lines", () => {
  const source = [
    'import { test as scenario } from "node:test";',
    'scenario(`Reports ${caseName}',
    'with a physical continuation`, () => {});',
  ].join("\n");
  const parts = codeWritingSpans("engine/test/report.test.ts", source);
  assert.ok(parts.some((part) => part.opaque && part.text === "" && part.line === 2));
  assert.deepEqual(parts.filter((part) => !part.opaque).map(({ line, text }) => ({ line, text })), [
    { line: 2, text: "Reports " }, { line: 3, text: "\nwith a physical continuation" },
  ]);
  assert.equal(new Set(parts.map((part) => part.unit)).size, 1);
  assert.ok(parts.every((part) => !part.text.includes("caseName")));
  assert.deepEqual(findingsForSpans(parts, writingMatcher({ names: [], filler: [] })), []);
  for (const expression of ['"Load " + kind + " records"', '`Load plain records`']) {
    const concatenated = codeWritingSpans("engine/test/report.test.ts", 'import report from "node:test"; report(' + expression + ', () => {});');
    assert.equal(new Set(concatenated.map((part) => part.unit)).size, 1);
    assert.deepEqual(findingsForSpans(concatenated, writingMatcher({ names: [], filler: [] })), []);
    assert.ok(concatenated.every((part) => !part.text.includes("kind")));
  }
});

test("Selects assertion messages without selecting compared values", () => {
  const source = [
    'import check, { strictEqual as same, ok as t } from "node:assert/strict";',
    'import * as checks from "node:assert/strict";',
    'check(true, "Callable — report");',
    'check.ok(true, "Boolean — report");',
    'same("Actual — fixture", "Expected — fixture", "Equality — report");',
    'checks.match("Actual — fixture", /Fixture/, "Match — report");',
    't(true, "Alias — report");',
    'check.partialDeepStrictEqual({ message: "Actual — fixture" }, { message: "Expected — fixture" }, "Partial — report");',
    'check.ifError(new Error("Fixture — error"));',
  ].join("\n");
  const parts = codeWritingSpans("engine/test/report.test.ts", source);
  assert.deepEqual(parts.filter((part) => !part.opaque).map((part) => part.text), [
    "Callable — report", "Boolean — report", "Equality — report", "Match — report", "Alias — report", "Partial — report",
  ]);
  assert.ok(parts.every((part) => part.kind === "prose" && part.decoded));
});

test("Uses the actual assertion overload message priority", () => {
  const source = [
    'import check from "node:assert/strict";',
    'check.throws(() => {}, "Throws — report");',
    'check.rejects(async () => {}, /Fixture/, "Rejects — report");',
    'check.throws(() => {}, new Error("Fixture — expected error"));',
    'check.throws(() => {}, "Fixture — invalid predicate", "Fixture — invalid third argument");',
    'check.rejects(async () => {}, "Fixture — invalid predicate", "Fixture — invalid third argument");',
    'check.doesNotThrow(() => {}, "Priority — report", "Fixture — ignored third argument");',
    'check.doesNotReject(async () => {}, /Fixture/, "Promise — report");',
    'check.doesNotReject(async () => {}, "Priority promise — report", "Fixture — ignored third argument");',
    'check.throws(() => {}, SyntaxError, new Error("Thrown error — report"));',
    'check.equal(new Error("Fixture — actual error"), new Error("Fixture — expected error"), new Error("Error — report"));',
    'check.fail("Failure — report");',
    'check.fail("Fixture — actual", "Fixture — expected");',
    'check.fail("Fixture — actual", "Fixture — expected", "Legacy — report", "Fixture — operator", helper);',
    'check.strictEqual(...caseValues, "Fixture — unstable slot", "Fixture — unknown slot");',
  ].join("\n");
  const parts = codeWritingSpans("engine/test/report.test.ts", source);
  assert.deepEqual(parts.filter((part) => !part.opaque).map((part) => part.text), [
    "Throws — report", "Rejects — report", "Priority — report", "Promise — report", "Priority promise — report", "Thrown error — report", "Error — report", "Failure — report", "Legacy — report",
  ]);
});

test("Keeps nested assertion specimens inside outer assertion data", () => {
  const source = [
    'import { test as scenario } from "node:test";',
    'import check from "node:assert/strict";',
    'scenario("Outer — test report", () => {',
    '  check.throws(() => check.fail("Fixture — nested failure"), { message: "Fixture — expected message" }, "Outer — assertion report");',
    '  check.ok(true, "Body — assertion report");',
    '});',
  ].join("\n");
  assert.deepEqual(codeWritingSpans("engine/test/report.test.ts", source).filter((part) => !part.opaque).map((part) => part.text), [
    "Outer — test report", "Outer — assertion report", "Body — assertion report",
  ]);
});

test("Respects lexical and hoisted shadows of imported reports", () => {
  const source = [
    'import { test as scenario } from "node:test";',
    'import check from "node:assert/strict";',
    'function parameters(scenario, check) { scenario("Fixture — parameter", () => {}); check.ok(true, "Fixture — parameter"); }',
    'function hoisted() { check.ok(true, "Fixture — hoisted"); if (false) { var check; } }',
    '{ scenario("Fixture — temporal binding", () => {}); let scenario; }',
    'try {} catch ({ reason: check }) { check.ok(true, "Fixture — catch"); }',
    'for (const scenario of cases) { scenario("Fixture — loop", () => {}); }',
    'switch (kind) { case 0: scenario("Fixture — switch", () => {}); break; default: let scenario; }',
    'function classes() { class check { method() { check.ok(true, "Fixture — class"); } } }',
    'function destructured() { check.ok(true, "Fixture — destructured"); const { reader: check } = value; }',
  ].join("\n");
  assert.deepEqual(codeWritingSpans("engine/test/report.test.ts", source), []);
});

test("Separates parameter evaluation from hoisted body variables", () => {
  const source = [
    'import check from "node:assert/strict";',
    'function reader(value = check.ok(true, "Parameter — report")) {',
    '  check.ok(true, "Fixture — body shadow");',
    '  var check;',
    '}',
    'class Reader { static { var check; check.ok(true, "Fixture — static block"); } }',
    'check.ok(true, "Outer — report");',
  ].join("\n");
  assert.deepEqual(codeWritingSpans("engine/test/report.test.ts", source).filter((part) => !part.opaque).map((part) => part.text), ["Parameter — report", "Outer — report"]);
});

test("Preserves literal fixtures and protected presentation contexts", () => {
  const fixture = 'import report from "node:test"; report("Fixture — title", () => {});';
  assert.deepEqual(codeWritingSpans("engine/test/fixtures/external.ts", fixture), []);
  const source = [
    'import check from "node:assert/strict";',
    'const view = <><code>{() => check.ok(true, "Fixture — code")}</code><q>{() => check.ok(true, "Fixture — quote")}</q></>;',
    'translate(() => check.ok(true, "Fixture — translation"));',
    'const localized = <span lang="fr">{() => check.ok(true, "Fixture — localized")}</span>;',
  ].join("\n");
  assert.deepEqual(codeWritingSpans("engine/test/report.test.tsx", source), []);
  const typed = 'import type { test as scenario } from "node:test"; scenario("Fixture — type only", () => {});';
  assert.deepEqual(codeWritingSpans("engine/test/report.test.ts", typed), []);
});

test("Recognizes authenticated aliases that resemble translation helpers", () => {
  const source = [
    'import t from "node:test";',
    'import { ok as translate } from "node:assert/strict";',
    't("Alias — test report", () => { translate(true, "Alias — message report"); });',
    'function shadowed(t) { t(() => translate(true, "Fixture — translated payload")); }',
  ].join("\n");
  assert.deepEqual(codeWritingSpans("engine/test/report.test.ts", source).filter((part) => !part.opaque).map((part) => part.text), [
    "Alias — test report", "Alias — message report",
  ]);
});

test("Resolves nested report scopes without losing lexical shadows", () => {
  const source = ['import check from "node:assert/strict";'];
  for (let level = 0; level < 64; level += 1) {
    source.push("{");
    if (level === 32) source.push("let check;");
    source.push('check.ok(true, "Nested — report");');
  }
  source.push("}".repeat(64), 'check.ok(true, "Outer — report");');
  const text = source.join("\n");
  const parsed = parseWritingCode("engine/test/report.test.ts", text);
  const parts = codeWritingSpans("engine/test/report.test.ts", text, parsed);
  assert.equal(parts.filter((part) => !part.opaque).length, 33);
  assert.equal(parts.at(-1)!.text, "Outer — report");
});

test("Keeps proven report ordinals before trailing spreads", () => {
  const source = [
    'import report from "node:test";',
    'import check from "node:assert/strict";',
    'report("Getting Started", ...[() => {}]);',
    'check.ok(value, "Authored — message", ...extras);',
    'check.equal(actual, expected, "Compared — message", ...extras);',
    'check.doesNotThrow(() => {}, "Priority — message", ...extras);',
    'report(...setup, "Fixture — unstable title");',
    'check.ok(...values, "Fixture — unstable message");',
    'check.equal(actual, ...values, "Fixture — unstable message");',
  ].join("\n");
  const parts = codeWritingSpans("engine/test/report.test.ts", source);
  assert.deepEqual(parts.filter((part) => !part.opaque).map((part) => part.text), [
    "Getting Started", "Authored — message", "Compared — message", "Priority — message",
  ]);
  assert.ok(findingsForSpans(parts, writingMatcher({ names: [], filler: [] })).some((finding) => finding.line === 3 && finding.rule === "writing_sentence_case"));
});

test("Keeps arity-dependent spread specimens opaque", () => {
  const source = [
    'import check from "node:assert/strict";',
    'check.fail("Fixture — possible message", ...rest);',
    'check.fail(actual, expected, "Fixture — possible message", ...rest);',
    'check.throws(fn, "Fixture — possible message", ...rest);',
    'check.rejects(promise, "Fixture — possible message", ...rest);',
  ].join("\n");
  assert.deepEqual(codeWritingSpans("engine/test/report.test.ts", source), []);
});

test("Protects custom imported and shadowed constructor payloads", () => {
  const source = [
    'import check from "node:assert/strict";',
    'class StatusError extends Error { constructor(code) { super("Request failed"); this.code = code; } }',
    'check.fail(new StatusError("Stored Fixture Bytes"));',
    'function shadowed(Error) { check.fail(new Error("Fixture — local payload")); }',
    'check.fail(new AggregateError(["Fixture — error data"], "Fixture — different signature"));',
  ].join("\n");
  assert.deepEqual(codeWritingSpans("engine/test/report.test.ts", source), []);
  const imported = 'import check from "node:assert/strict"; import Error from "./status-error.ts"; check.fail(new Error("Fixture — imported payload"));';
  assert.deepEqual(codeWritingSpans("engine/test/report.test.ts", imported), []);
});

test("Retains known native constructor messages through transparent wrappers", () => {
  const source = [
    'import check from "node:assert/strict";',
    'check.fail(new Error("Native — report"));',
    'check.fail((new TypeError("Wrapped — report")) as Error);',
    'check.fail((new RangeError("Satisfied — report")) satisfies Error);',
    'check.fail((new URIError("Present — report"))!);',
    'check.throws(fn, new Error("Fixture — error filter"), "Outer — report");',
  ].join("\n");
  assert.deepEqual(codeWritingSpans("engine/test/report.test.ts", source).filter((part) => !part.opaque).map((part) => part.text), [
    "Native — report", "Wrapped — report", "Satisfied — report", "Present — report", "Outer — report",
  ]);
});

test("Evaluates computed method keys outside parameter scopes", () => {
  const source = [
    'import check from "node:assert/strict";',
    'const object = { [check.ok(true, "Object key — report")](check) { check.ok(true, "Fixture — parameter"); } };',
    'class Reader { [check.ok(true, "Class key — report")](check) { check.ok(true, "Fixture — parameter"); } }',
  ].join("\n");
  assert.deepEqual(codeWritingSpans("engine/test/report.test.ts", source).filter((part) => !part.opaque).map((part) => part.text), [
    "Object key — report", "Class key — report",
  ]);
});

test("Isolates namespace enum and import-equals value bindings", () => {
  const source = [
    'import check from "node:assert/strict";',
    'namespace Inner { const check = { ok(...values: unknown[]) {} }; check.ok(true, "Fixture — namespace"); }',
    'namespace Local { export function check() {} export namespace check { export function equal(...values: unknown[]) {} } }',
    'namespace Imported { import check = Local.check; check.equal(actual, expected, "Fixture — alias"); }',
    'namespace Enumerated { enum check { code = 1 } namespace check { export function equal(...values: unknown[]) {} } check.equal(actual, expected, "Fixture — enum"); }',
    'check.ok(true, "Outside — report");',
  ].join("\n");
  assert.deepEqual(codeWritingSpans("engine/test/report.test.ts", source).filter((part) => !part.opaque).map((part) => part.text), ["Outside — report"]);
});

test("Shares exported value masks across merged namespaces in either order", () => {
  for (const declarations of [
    ['namespace Inner { export const check = { ok(...values: unknown[]) {} }; }', 'namespace Inner { check.ok(true, "Fixture — merged export"); }'],
    ['namespace Inner { check.ok(true, "Fixture — later export"); }', 'namespace Inner { export const check = { ok(...values: unknown[]) {} }; }'],
  ]) {
    const source = ['import check from "node:assert/strict";', ...declarations, 'check.ok(true, "Outside — report");'].join("\n");
    assert.deepEqual(codeWritingSpans("engine/test/report.test.ts", source).filter((part) => !part.opaque).map((part) => part.text), ["Outside — report"]);
  }
});

test("Keeps private namespace members local and distinct owners separate", () => {
  const source = [
    'import check from "node:assert/strict";',
    'namespace Inner { const check = { ok(...values: unknown[]) {} }; check.ok(true, "Fixture — private member"); }',
    'namespace Inner { check.ok(true, "Sibling — report"); }',
    'namespace Left { namespace Same { export const check = { ok(...values: unknown[]) {} }; } namespace Same { check.ok(true, "Fixture — left export"); } }',
    'namespace Right { namespace Same { check.ok(true, "Distinct owner — report"); } }',
    'namespace Open { check.ok(true, "Unshadowed — report"); }',
    'check.ok(true, "Outside — report");',
  ].join("\n");
  assert.deepEqual(codeWritingSpans("engine/test/report.test.ts", source).filter((part) => !part.opaque).map((part) => part.text), [
    "Sibling — report", "Distinct owner — report", "Unshadowed — report", "Outside — report",
  ]);
});

test("Joins nested exported and dotted namespace members", () => {
  for (const declarations of [
    [
      'namespace Outer { export namespace Inner { export const check = { ok(...values: unknown[]) {} }; } }',
      'namespace Outer { export namespace Inner { check.ok(true, "Fixture — nested export"); } }',
      'namespace Outer.Inner { check.ok(true, "Fixture — dotted export"); }',
    ],
    [
      'namespace Outer.Inner { check.ok(true, "Fixture — later nested export"); }',
      'namespace Outer { export namespace Inner { export const check = { ok(...values: unknown[]) {} }; } }',
    ],
  ]) {
    const source = ['import check from "node:assert/strict";', ...declarations, 'check.ok(true, "Outside — report");'].join("\n");
    assert.deepEqual(codeWritingSpans("engine/test/report.test.ts", source).filter((part) => !part.opaque).map((part) => part.text), ["Outside — report"]);
  }
  const local = [
    'import check from "node:assert/strict";',
    'namespace Outer { const check = { ok(...values: unknown[]) {} }; export namespace Inner { check.ok(true, "Fixture — enclosing private member"); } }',
    'namespace Outer { export namespace Inner { check.ok(true, "Sibling nested — report"); } }',
  ].join("\n");
  assert.deepEqual(codeWritingSpans("engine/test/report.test.ts", local).filter((part) => !part.opaque).map((part) => part.text), ["Sibling nested — report"]);
});

test("Shares only exported runtime value names across declarations", () => {
  const source = [
    'import check from "node:assert/strict";',
    'namespace Destructured { export const { check } = fixture; } namespace Destructured { check.ok(true, "Fixture — destructured export"); }',
    'namespace Functions { export function check() {} } namespace Functions { check.ok(true, "Fixture — function export"); }',
    'namespace Classes { export class check {} } namespace Classes { check.ok(true, "Fixture — class export"); }',
    'namespace Enums { export enum check { code = 1 } } namespace Enums { check.ok(true, "Fixture — enum export"); }',
    'namespace Local { export const check = fixture; } namespace Aliases { export import check = Local.check; } namespace Aliases { check.ok(true, "Fixture — import alias"); }',
    'namespace Typed { export type check = unknown; export interface Error { code: string; } }',
    'namespace Typed { check.ok(true, "Type-only — report"); check.fail(new Error("Native constructor — report")); }',
  ].join("\n");
  assert.deepEqual(codeWritingSpans("engine/test/report.test.ts", source).filter((part) => !part.opaque).map((part) => part.text), [
    "Type-only — report", "Native constructor — report",
  ]);
});

test("Preserves empty ambient module identities beside native reports", () => {
  const source = [
    'import check from "node:assert/strict";',
    'declare module "" {}',
    'check.ok(true, "Outside — report");',
  ].join("\n");
  assert.deepEqual(codeWritingSpans("engine/test/report.test.ts", source).filter((part) => !part.opaque).map((part) => part.text), ["Outside — report"]);
});

test("visible JSX and explicit attributes preserve physical lines and raw entities", () => {
  const source = [
    "const view = <section>",
    samples.code.heading,
    '  <input aria-label="Search NASA records" placeholder={"Search\\u2014records"} />',
    "  <p>First line",
    "    second line</p>",
    "</section>;",
  ].join("\r\n");
  assert.deepEqual(withoutJsxFlowMetadata("view.tsx", source), [
    { line: 2, text: "Current — status", kind: "label", decoded: true },
    { line: 2, text: "Current — status", kind: "label", decoded: true },
    { line: 3, text: "Search NASA records", kind: "label", decoded: true },
    { line: 3, text: "Search—records", kind: "label", decoded: true },
    { line: 4, text: "First line", kind: "prose", decoded: true },
    { line: 5, text: "second line", kind: "prose", decoded: true },
  ]);
});

test("error and CLI fragments preserve escapes, quasis and multiline offsets", () => {
  const source = [
    'throw new InputError("First\\nsecond\\u2014message", "schema_code", { nativeContext: "Engine Tests" });',
    'console.error(`First line',
    'second ${userControlled} third line`);',
    String.raw`process.stderr.write("Try \"again\".");`,
    'const key = "Unrelated \\u2014 value";',
  ].join("\n");
  assert.deepEqual(withoutJsxFlowMetadata("cli.ts", source), [
    { line: 1, text: "First\nsecond—message", kind: "prose", decoded: true, sentenceStart: true },
    { line: 2, text: "First line", kind: "prose", decoded: true, sentenceStart: true },
    { line: 3, text: "second", kind: "prose", decoded: true },
    { line: 3, text: "third line", kind: "prose", decoded: true },
    { line: 4, text: 'Try \"again\".', kind: "prose", decoded: true, sentenceStart: true },
  ]);
});

test("JSX conditional display selects only literal output, never identifiers", () => {
  const source = '<button>{ready ? "Review changes" : `Wait for ${status}`}</button>';
  assert.deepEqual(withoutJsxFlowMetadata("view.tsx", source), [
    { line: 1, text: "Review changes", kind: "label", decoded: true },
    { line: 1, text: "Wait for", kind: "label", decoded: true },
  ]);
});

test("identifiers, schemas, check names, arbitrary object values and fixture literals stay out", () => {
  const source = [
    'const schema = { title: "Schema Title", label: "Native Context", message: "Fixture prose" };',
    'const nativeContext = "Engine Tests";',
    'const view = <div id="Native ID" data-label="Schema Value" aria-labelledby="Title ID" className="Native Class" />;',
    'test("Fixture Title", () => { console.error("Fixture Message"); throw new Error("Fixture Failure"); });',
    'expect(() => { throw new InputError("Expected Fixture", "code"); });',
    'const translated = t("Bonjour Monde");',
    'const dictionary = { fr: { label: "Bonjour Monde" } };',
    'const french = <div lang="fr"><h1>Bonjour Monde</h1><input aria-label="Bonjour Monde" /></div>;',
    'const quoted = <pre><code>Actual External Quote</code></pre>;',
  ].join("\n");
  assert.deepEqual(withoutJsxFlowMetadata("view.tsx", source), []);
});

test("comments exclude directives, code, examples, quoted text and inline code", () => {
  const source = [
    "// Explain the boundary.",
    "// eslint-disable-next-line no-console",
    "/**",
    " * Explain another boundary.",
    " * ```ts",
    ' * console.error("External Example");',
    " * ```",
    " * > External quoted prose.",
    " * @example",
    ' * throw new Error("Example Message");',
    " * @returns The original value.",
    " * Preserve `Native Context` exactly.",
    " */",
    "const value = 1;",
  ].join("\n");
  assert.deepEqual(withoutJsxFlowMetadata("comments.ts", source), [
    { line: 1, text: "Explain the boundary.", kind: "prose", sentenceStart: true },
    { line: 4, text: "Explain another boundary.", kind: "prose", sentenceStart: true },
    { line: 12, text: "Preserve   exactly.", kind: "prose" },
  ]);
});

test("only imported Commander presentation arguments admit strings", () => {
  const source = [
    'import { Command as Cli, program } from "commander";',
    "const command = new Cli();",
    'command.option("--schema-key <id>", "Select the current record");',
    'command.description("Review current records");',
    'program.argument("<native-id>", "Choose a record");',
    'unrelated.option("Schema Key", "Fixture Value");',
    'command.name("Native Command");',
    'new Cli().option("--flag", "Select another record").description("Review another record");',
  ].join("\n");
  assert.deepEqual(withoutJsxFlowMetadata("cli.ts", source), [
    { line: 3, text: "Select the current record", kind: "prose", decoded: true, sentenceStart: true },
    { line: 4, text: "Review current records", kind: "prose", decoded: true, sentenceStart: true },
    { line: 5, text: "Choose a record", kind: "prose", decoded: true, sentenceStart: true },
    { line: 8, text: "Select another record", kind: "prose", decoded: true, sentenceStart: true },
    { line: 8, text: "Review another record", kind: "prose", decoded: true, sentenceStart: true },
  ]);
});

test("one supplied Babel parse serves syntax and extraction", () => {
  const source = '<h1 title="Current status">Review changes</h1>';
  const parsed = parseWritingCode("view.tsx", source);
  assert.equal(parsed.type, "File");
  assert.deepEqual(withoutJsxFlowMetadata("view.tsx", source, parsed), withoutJsxFlowMetadata("view.tsx", source));
});

test("input action text is a label while stored values and namespace translations stay out", () => {
  const source = [
    '<input type="submit" value="Review changes" />;',
    '<input type="text" value="Native Value" />;',
    '<div xml:lang="fr"><h1>Bonjour Monde</h1></div>;',
    '<i18n.Trans>{t("Bonjour Monde")}</i18n.Trans>;',
    '<CodeBlock>const copied = "External Example";</CodeBlock>;',
  ].join("\n");
  assert.deepEqual(withoutJsxFlowMetadata("view.tsx", source), [
    { line: 1, text: "Review changes", kind: "label", decoded: true },
  ]);
});

test("fixture helper literals stay unchanged while authored comments remain eligible", () => {
  const source = [
    "// Explain the fixture boundary.",
    "export function makeError() {",
    "  // Keep this authored explanation.",
    '  return new InputError("Fixture Message", "native_code");',
    "}",
    'const view = <Button title="Fixture Title">Fixture Label</Button>;',
  ].join("\n");
  assert.deepEqual(withoutJsxFlowMetadata("engine/test/helpers/error.tsx", source), [
    { line: 1, text: "Explain the fixture boundary.", kind: "prose", sentenceStart: true },
    { line: 3, text: "Keep this authored explanation.", kind: "prose", sentenceStart: true },
  ]);
});

test("returned and explicitly reported diagnostic messages preserve machine fields", () => {
  const source = [
    'function diagnostic() { return { message: "Human diagnostic", messageText: "Current status", context: "Engine Tests", code: "native_code" }; }',
    'context.addIssue({ message: "Choose a current record", code: "custom_code" });',
    'const schema = { message: "Schema Fixture", label: "Schema Label", context: "Native Context" };',
  ].join("\n");
  assert.deepEqual(withoutJsxFlowMetadata("diagnostic.ts", source), [
    { line: 1, text: "Human diagnostic", kind: "prose", decoded: true, sentenceStart: true },
    { line: 1, text: "Current status", kind: "prose", decoded: true, sentenceStart: true },
    { line: 2, text: "Choose a current record", kind: "prose", decoded: true, sentenceStart: true },
  ]);
});

test("common markup roles and custom label elements share label semantics", () => {
  const source = [
    '<div role="button">Review Changes</div>;',
    '<Button>Review changes</Button>;',
    '<Heading>Current status</Heading>;',
    '<Label>Choose a record</Label>;',
    '<FormattedMessage id="native_translation_key" defaultMessage="Current status" />;',
  ].join("\n");
  assert.deepEqual(withoutJsxFlowMetadata("view.tsx", source), [
    { line: 1, text: "Review Changes", kind: "label", decoded: true },
    { line: 2, text: "Review changes", kind: "label", decoded: true },
    { line: 3, text: "Current status", kind: "label", decoded: true },
    { line: 4, text: "Choose a record", kind: "label", decoded: true },
    { line: 5, text: "Current status", kind: "label", decoded: true },
  ]);
});

test("static English JSX expressions stay eligible and dynamic language stays out", () => {
  const source = [
    '<section lang={"en"}><h1>Review changes</h1></section>;',
    '<section lang={`en-CA`}><h1>Current status</h1></section>;',
    '<section lang={language}><h1>External Translated Text</h1></section>;',
    '<section lang={"fr"}><h1>Bonjour Monde</h1></section>;',
  ].join("\n");
  assert.deepEqual(withoutJsxFlowMetadata("view.tsx", source), [
    { line: 1, text: "Review changes", kind: "label", decoded: true },
    { line: 2, text: "Current status", kind: "label", decoded: true },
  ]);
});

test("sentence openers do not leak onto physical comment or template continuations", () => {
  const source = [
    "// Explain this boundary with",
    "// a wrapped continuation.",
    "console.error(`Start the message",
    "with a wrapped continuation ${userControlled} and another fragment`);",
    'throw new Error(prefix + " a continuation.");',
    'console.error("—");',
  ].join("\n");
  assert.deepEqual(withoutJsxFlowMetadata("diagnostic.ts", source), [
    { line: 1, text: "Explain this boundary with", kind: "prose", sentenceStart: true },
    { line: 2, text: "a wrapped continuation.", kind: "prose" },
    { line: 3, text: "Start the message", kind: "prose", decoded: true, sentenceStart: true },
    { line: 4, text: "with a wrapped continuation", kind: "prose", decoded: true },
    { line: 4, text: "and another fragment", kind: "prose", decoded: true },
    { line: 5, text: "a continuation.", kind: "prose", decoded: true },
    { line: 6, text: "—", kind: "prose", decoded: true, sentenceStart: true },
  ]);
});

test("JavaScript escapes use Babel cooked values while HTML-looking strings stay literal", () => {
  const source = samples.code.javascriptMessage;
  assert.deepEqual(withoutJsxFlowMetadata("diagnostic.ts", source), [
    { line: 1, text: "Save — retry", kind: "prose", decoded: true, sentenceStart: true },
    { line: 1, text: samples.code.literalMessage, kind: "prose", decoded: true, sentenceStart: true },
  ]);
});

test("JSX entities are decoded exactly once by Babel", () => {
  const source = samples.code.jsxParagraph;
  assert.deepEqual(withoutJsxFlowMetadata("view.tsx", source), [
    { line: 1, text: "Save — retry", kind: "label", decoded: true },
    { line: 1, text: samples.code.literalMessage, kind: "prose", decoded: true },
  ]);
});

test("cooked newlines and Unicode retain their physical source lines", () => {
  const source = [
    'console.error("First \\',
    String.raw`second \u{1F600}\x21");`,
    samples.code.jsxFirstLine,
    samples.code.jsxSecondLine,
  ].join("\r\n");
  assert.deepEqual(withoutJsxFlowMetadata("view.tsx", source), [
    { line: 1, text: "First", kind: "prose", decoded: true, sentenceStart: true },
    { line: 2, text: "second 😀!", kind: "prose", decoded: true },
    { line: 3, text: samples.code.cookedFirstLine, kind: "prose", decoded: true },
    { line: 4, text: samples.code.cookedSecondLine, kind: "prose", decoded: true },
  ]);
});

test("inline JSX formatting and anchors inherit one visible phrase", () => {
  const match = writingMatcher({ names: [], filler: [] });
  for (const [source, expected] of [
    ['const ui = <button>Getting <strong>Started</strong></button>;', [{ line: 1, rule: "writing_sentence_case" }]],
    ['const ui = <button>Set up <strong>the</strong> app</button>;', []],
    ['const ui = <p>Read <a href="/docs">the instructions</a> here.</p>;', []],
    ['const ui = <p>The build finished. <span>review</span> the result.</p>;', [{ line: 1, rule: "writing_sentence_case" }]],
  ] as const) {
    assert.deepEqual(findingsForSpans(codeWritingSpans("App.tsx", source), match), expected);
  }
  const parts = codeWritingSpans("App.tsx", '<button>Set up <strong>the</strong> app</button>');
  assert.equal(new Set(parts.map((part) => part.unit)).size, 1);
  assert.equal(parts.map((part) => part.text).join(""), "Set up the app");
  assert.ok(parts.every((part) => part.kind === "label" && part.decoded));
});

test("JSX soft wraps keep physical lines in one prose unit", () => {
  const source = 'const ui = <p>It is important to\nnote that the source is unchanged.</p>;';
  const parts = codeWritingSpans("App.tsx", source);
  assert.deepEqual(parts.map(({ line, text }) => ({ line, text })), [
    { line: 1, text: "It is important to" },
    { line: 2, text: "\nnote that the source is unchanged." },
  ]);
  assert.equal(parts[0]!.unit, parts[1]!.unit);
  assert.deepEqual(findingsForSpans(parts, writingMatcher({ names: [], filler: ["It is important to note that"] })), [
    { line: 1, rule: "writing_formulaic_phrase" },
  ]);
});

test("inline code and dynamic rendered values occupy opaque positions", () => {
  const parts = codeWritingSpans("App.tsx", '<h2><code>git</code> commands</h2>');
  assert.equal(parts.length, 2);
  assert.equal(parts[0]!.opaque, true);
  assert.equal(parts[0]!.text, "");
  assert.equal(parts[0]!.unit, parts[1]!.unit);
  assert.equal(parts[1]!.text, " commands");
  assert.deepEqual(findingsForSpans(parts, writingMatcher({ names: [], filler: [] })), []);
  const dynamic = codeWritingSpans("App.tsx", '<p>Review {userText} next.</p>');
  assert.ok(dynamic.some((part) => part.opaque && part.text === ""));
  assert.equal(dynamic.map((part) => part.text).join(""), "Review  next.");
  assert.ok(dynamic.every((part) => !part.text.includes("userText")));
});

test("JSX attributes keep their own label units outside body flow", () => {
  const source = '<button title="Review Changes">Review <strong>changes</strong></button>';
  const parts = codeWritingSpans("App.tsx", source);
  assert.notEqual(parts[0]!.unit, parts[1]!.unit);
  assert.deepEqual(findingsForSpans(parts, writingMatcher({ names: [], filler: [] })), [
    { line: 1, rule: "writing_sentence_case" },
  ]);
});

test("complete multi-field stdout records preserve authored protocol keys", () => {
  const source = String.raw`process.stdout.write("base=" + base + "\nrepository=" + repository + "\nrevision=" + revision + "\n");`;
  assert.deepEqual(codeWritingSpans("report.ts", source), []);
  const template = 'process.stdout.write(`base=${base}\\nrevision=${revision}\\n`);';
  assert.deepEqual(codeWritingSpans("report.ts", template), []);
  assert.deepEqual(codeWritingSpans("report.ts", String.raw`process.stdout.write("status=" + status + "\n");`), []);
  assert.deepEqual(codeWritingSpans("report.ts", String.raw`process.stdout.write("base=" + base + "\nbase=" + revision + "\n");`), []);
});

test("human output and incomplete or mixed stdout formats remain eligible", () => {
  for (const source of [
    String.raw`process.stdout.write("Use mode=fast for setup.");`,
    String.raw`process.stdout.write("base=" + base + "\nrevision=" + revision);`,
    String.raw`process.stdout.write("base=" + base + "\nrevision=" + revision + "\nReady for review.\n");`,
    String.raw`process.stdout.write("base=" + base + "\\nrevision=" + revision + "\\n");`,
    String.raw`process.stdout.write("Base=" + base + "\nRevision=" + revision + "\n");`,
  ]) assert.ok(codeWritingSpans("report.ts", source).length > 0, source);
});

test("stdout format recognition does not suppress stderr or console diagnostics", () => {
  for (const target of ["process.stderr.write", "console.error", "console.log"]) {
    const source = target + String.raw`("base=" + base + "\nrevision=" + revision + "\n");`;
    const spans = codeWritingSpans("diagnostic.ts", source);
    assert.ok(spans.some((span) => span.text === "base=" && span.sentenceStart));
  }
  assert.deepEqual(codeWritingSpans("report.ts", "process.stdout.write(JSON.stringify(record));"), []);
});

test("quoted comment contents are opaque while natural authored labels remain prose", () => {
  const quoted = codeWritingSpans("comments.ts", "// The provider replied “one — two”.");
  assert.ok(quoted.some((span) => span.opaque && span.text === ""));
  assert.ok(quoted.every((span) => !span.text.includes("one — two")));
  assert.deepEqual(findingsForSpans(quoted, writingMatcher({ names: [], filler: [] })), []);
  const copied = codeWritingSpans("comments.ts", '// A quoted example: "user — words".');
  assert.ok(copied.some((span) => span.opaque));
  assert.deepEqual(findingsForSpans(copied, writingMatcher({ names: [], filler: [] })), []);
  const note = codeWritingSpans("comments.ts", "// Note: Read — first.");
  assert.ok(findingsForSpans(note, writingMatcher({ names: [], filler: [] })).some((finding) => finding.line === 1 && finding.rule === "writing_em_dash"));
  for (const source of [
    '// Show “one — two” in the dialog.',
    '// The label is "Build — settings".',
  ]) {
    const authored = codeWritingSpans("comments.ts", source);
    assert.ok(authored.every((span) => !span.opaque));
    assert.ok(findingsForSpans(authored, writingMatcher({ names: [], filler: [] })).some((finding) => finding.line === 1 && finding.rule === "writing_em_dash"));
  }
});

test("dynamic control flow keeps authored JSX descendants discoverable", () => {
  for (const source of [
    'const ui = <section>{ready && <h2>Build Settings</h2>}</section>;',
    'const ui = <section>{records.map(() => <button>Read Guide</button>)}</section>;',
  ]) {
    const parts = codeWritingSpans("App.tsx", source);
    assert.deepEqual(findingsForSpans(parts, writingMatcher({ names: [], filler: [] })), [
      { line: 1, rule: "writing_sentence_case" },
    ]);
    assert.ok(parts.some((part) => part.opaque));
  }
});
