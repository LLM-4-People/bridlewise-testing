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

test("visible JSX and explicit attributes preserve physical lines and raw entities", () => {
  const source = [
    "const view = <section>",
    '  <h1 title="Current &#x2014; status">Current &mdash; status</h1>',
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
  const source = String.raw`throw new Error("Save \u2014 retry"); console.log("Show &mdash; literally");`;
  assert.deepEqual(withoutJsxFlowMetadata("diagnostic.ts", source), [
    { line: 1, text: "Save — retry", kind: "prose", decoded: true, sentenceStart: true },
    { line: 1, text: "Show &mdash; literally", kind: "prose", decoded: true, sentenceStart: true },
  ]);
});

test("JSX entities are decoded exactly once by Babel", () => {
  const source = '<p title="Save &mdash; retry">Show &amp;mdash; literally</p>;';
  assert.deepEqual(withoutJsxFlowMetadata("view.tsx", source), [
    { line: 1, text: "Save — retry", kind: "label", decoded: true },
    { line: 1, text: "Show &mdash; literally", kind: "prose", decoded: true },
  ]);
});

test("cooked newlines and Unicode retain their physical source lines", () => {
  const source = [
    'console.error("First \\',
    String.raw`second \u{1F600}\x21");`,
    '<p>First &#10; same &amp;mdash;',
    'second &unknown; &#x1F600;</p>;',
  ].join("\r\n");
  assert.deepEqual(withoutJsxFlowMetadata("view.tsx", source), [
    { line: 1, text: "First", kind: "prose", decoded: true, sentenceStart: true },
    { line: 2, text: "second 😀!", kind: "prose", decoded: true },
    { line: 3, text: "First \n same &mdash;", kind: "prose", decoded: true },
    { line: 4, text: "second &unknown; 😀", kind: "prose", decoded: true },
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
