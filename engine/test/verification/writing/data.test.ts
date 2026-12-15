import assert from "node:assert/strict";
import test from "node:test";
import { dataWritingSpans, yamlWritingSpans } from "../../../scripts/verification/writing-data.ts";

const compact = (spans: ReturnType<typeof dataWritingSpans>) => spans.map(({ line, text, kind }) => ({ line, text: text.trim(), kind }));

test("Structured metadata preserves embedded elements and reads ordinary comparisons", () => {
  const fields = { title: "<strong>Sample title</strong>", description: "Keep the count < 10." };
  const spans = dataWritingSpans("docs/page.json", JSON.stringify(fields));
  assert.deepEqual(compact(spans), [{ line: 1, text: fields.description, kind: "prose" }]);
});

test("writing data: JSON uses value positions and keeps duplicate authored occurrences", () => {
  const source = '{\n  "title":\n    "First Heading",\n  "description": "One value",\n  "title": "Second Heading"\n}';
  assert.deepEqual(compact(dataWritingSpans("docs/tool.json", source)), [
    { line: 3, text: "First Heading", kind: "label" },
    { line: 4, text: "One value", kind: "prose" },
    { line: 5, text: "Second Heading", kind: "label" },
  ]);
});

test("writing data: JSON decodes escaped values without confusing physical and decoded lines", () => {
  const source = '{\r\n "description": "A \\u2014 mark\\nnext line with \\"quotes\\""\r\n}';
  assert.deepEqual(compact(dataWritingSpans("docs/tool.json", source)), [
    { line: 2, text: 'A — mark', kind: "prose" },
    { line: 2, text: 'next line with "quotes"', kind: "prose" },
  ]);
});

test("writing data: JSON parser failures are explicit and do not echo payload text", () => {
  assert.throws(() => dataWritingSpans("docs/tool.json", '{"description":"SECRET"'), error => error instanceof SyntaxError && !error.message.includes("SECRET"));
  assert.throws(() => dataWritingSpans("docs/tool.json", '{"description": "trailing",}'), SyntaxError);
  assert.throws(() => dataWritingSpans("locales/fr.json", '{"description":"unclosed"'), SyntaxError);
});

test("writing data: package metadata preserves package identities, commands, payloads and format strings", () => {
  const source = JSON.stringify({ name: "Machine Name", description: "Reader guidance", scripts: { description: "command --flag" }, input: { title: "Payload Copy" }, examples: [{ description: "Copied example" }], help: "Run %s", title: "${user} Report", label: "Build Output" });
  assert.deepEqual(compact(dataWritingSpans("package.json", source)).map(({ text, kind }) => ({ text, kind })), [
    { text: "Reader guidance", kind: "prose" }, { text: "Build Output", kind: "label" },
  ]);
});

test("writing data: schema annotations are human but property names, defaults and examples are not", () => {
  const source = JSON.stringify({ $schema: "https://json-schema.org/draft/2020-12/schema", title: "API Configuration", properties: { default: { description: "A human annotation", default: { description: "A copied value" } }, description: { title: "Visible Label", examples: [{ title: "Copied Example" }] } }, enum: ["Raw Machine Name"] });
  assert.deepEqual(dataWritingSpans("config.schema.json", source).map(span => span.text), ["API Configuration", "A human annotation", "Visible Label"]);
});

test("writing data: supported YAML block, quote, flow sequence and comments use actual AST ranges", () => {
  const source = '# title: Comment Only\ntitle: "Visible # Label" # trailing\ndescription: |-\n  First line.\n  Second line.\nitems: [{label: "First Label"}, {label: \'Apostrophe\'\'s Label\'}]\n';
  assert.deepEqual(compact(dataWritingSpans("docs/tool.yaml", source)), [
    { line: 2, text: "Visible # Label", kind: "label" },
    { line: 4, text: "First line.", kind: "prose" },
    { line: 5, text: "Second line.", kind: "prose" },
    { line: 6, text: "First Label", kind: "label" },
    { line: 6, text: "Apostrophe's Label", kind: "label" },
  ]);
});

test("writing data: folded and quoted YAML values decode through the parser", () => {
  const source = 'description: >-\n  A folded\n  paragraph.\nhelp: "Escaped \\u2014 mark"\n';
  assert.deepEqual(compact(dataWritingSpans("docs/tool.yml", source)), [
    { line: 2, text: "A folded", kind: "prose" },
    { line: 3, text: "paragraph.", kind: "prose" },
    { line: 4, text: "Escaped — mark", kind: "prose" },
  ]);
});

test("writing data: GitHub forms distinguish visible labels and markdown from machine fields", () => {
  const source = [
    'name: "Report a Problem"', 'description: "Tell us what happened"', 'labels: ["Machine Label"]',
    'body:', '  - type: markdown', '    attributes:', '      value: |', '        Read these instructions.',
    '  - type: input', '    id: machine_field', '    attributes:', '      label: "Your Details"', '      description: "Explain the result"',
    '  - type: dropdown', '    attributes:', '      label: "Select Audience"', '      options: ["All Users", "Only Maintainers"]',
    '  - type: checkboxes', '    attributes:', '      options: [{label: "I agree", required: true}]',
  ].join('\n');
  assert.deepEqual(compact(dataWritingSpans(".github/ISSUE_TEMPLATE/bug.yml", source)), [
    { line: 1, text: "Report a Problem", kind: "label" }, { line: 2, text: "Tell us what happened", kind: "prose" },
    { line: 8, text: "Read these instructions.", kind: "prose" }, { line: 12, text: "Your Details", kind: "label" },
    { line: 13, text: "Explain the result", kind: "prose" }, { line: 16, text: "Select Audience", kind: "label" },
    { line: 17, text: "All Users", kind: "label" }, { line: 17, text: "Only Maintainers", kind: "label" },
    { line: 20, text: "I agree", kind: "label" },
  ]);
});

test("writing data: aliases are not expanded into authored descriptions", () => {
  const source = 'fixtures: &example {description: "Copied Text"}\ndescription: *example\nlabel: "Authored Label"\n';
  assert.deepEqual(dataWritingSpans("docs/tool.yml", source).map(span => span.text), ["Authored Label"]);
});

test("writing data: translation catalogs and workflow check contexts are preserved", () => {
  for (const path of ["locales/fr.json", "docs/tool.fr.yml", ".github/workflows/ci.yml", ".vscode/tasks.json"]) {
    const source = path.endsWith(".json") ? JSON.stringify({ name: "Native Check Name", title: "Translated Heading" }) : 'name: "Native Check Name"\ntitle: "Translated Heading"\n';
    assert.deepEqual(dataWritingSpans(path, source), []);
  }
  assert.deepEqual(dataWritingSpans("docs/tool.yml", 'lang: fr\ndescription: "Un texte traduit"\n'), []);
});

test("writing data: custom functional tags and template values are not human literals", () => {
  const source = 'title: !include dynamic_title\nhelp: "Use ${{ github.ref }}"\nlabel: user_identifier\ndescription: "Authored guidance"\n';
  const spans = dataWritingSpans("docs/tool.yml", source);
  assert.deepEqual(spans.map(span => span.text.replace(/\uFFFC/gu, "").trim()), ["Use", "Authored guidance"]);
  assert.ok(spans.every(span => !span.text.includes("github.ref")));
});

test("writing data: metadata markdown preserves code, quoted copies and link destinations", () => {
  const source = JSON.stringify({ description: "Read [the guide](https://example.invalid/a—b) and `machine—literal`.\n\n> Quoted — copy\n\n```sh\necho raw—fixture\n```\n\nAuthored — text." });
  const texts = dataWritingSpans("docs/tool.json", source).map(span => span.text);
  assert.equal(texts.join(""), "Read the guide and .Authored — text.");
  assert.ok(texts.every(text => !/https:|machine|Quoted|fixture/u.test(text)));
});

test("writing data: frontmatter offset is additive and shares the same classifier", () => {
  assert.deepEqual(compact(yamlWritingSpans('title: "Display Label"\ndescription: |\n  A description.\n', 7, "docs/guide.md")), [
    { line: 8, text: "Display Label", kind: "label" }, { line: 10, text: "A description.", kind: "prose" },
  ]);
  assert.throws(() => yamlWritingSpans('title: [broken', 1), SyntaxError);
  assert.throws(() => yamlWritingSpans('title: ok', -1), RangeError);
});

test("writing data: malformed YAML is explicit; unsupported file kinds are not guessed", () => {
  assert.throws(() => dataWritingSpans("docs/tool.yml", 'description: [broken'), SyntaxError);
  assert.throws(() => dataWritingSpans("docs/tool.yml", 'title: First\ntitle: Second\n'), SyntaxError);
  assert.deepEqual(dataWritingSpans("src/tool.ts", 'description: "Code Fixture"'), []);
});


test("writing data: form title prefill is functional while action and contact names are display labels", () => {
  assert.deepEqual(dataWritingSpans(".github/ISSUE_TEMPLATE/bug.yml", 'title: "[BUG] Functional Prefill"\nname: "Report Bug"\n').map(span => span.text), ["Report Bug"]);
  assert.deepEqual(dataWritingSpans("action.yml", 'name: "Run Action"\ndescription: "Run the tool"\ninputs: {token: {description: "Authentication token", default: "MACHINE_VALUE"}}\n').map(span => span.text), ["Run Action", "Run the tool", "Authentication token"]);
  assert.deepEqual(dataWritingSpans(".github/ISSUE_TEMPLATE/config.yml", 'contact_links: [{name: "Ask Maintainers", about: "Ask a question", url: "https://example.invalid"}]\n').map(span => span.text), ["Ask Maintainers", "Ask a question"]);
});

test("writing data: shouted authored labels remain labels and JSON schema examples remain copies", () => {
  assert.deepEqual(dataWritingSpans("docs/tool.json", '{"label":"IMPORTANT NOTICE","id":"IMPORTANT_NOTICE"}').map(span => span.text), ["IMPORTANT NOTICE"]);
  assert.deepEqual(dataWritingSpans("docs/tool.yml", 'title: NOTICE\n').map(span => span.kind), ["label"]);
});


test("writing data: prose openers are explicit and wrapped continuations are not openers", () => {
  const spans = dataWritingSpans("docs/tool.yml", "description: |-\n  A fresh opener\n  and a wrapped continuation.\n");
  assert.equal(spans[0]?.sentenceStart, true);
  assert.equal(spans[1]?.sentenceStart, undefined);
  assert.ok(spans.every(span => span.decoded === true));
  const afterCode = dataWritingSpans("docs/tool.json", JSON.stringify({ description: "`machine` continues the sentence." }));
  assert.ok(afterCode.some(span => span.opaque === true && span.text === ""));
  assert.equal(afterCode.find(span => span.text.trim())?.sentenceStart, undefined);
  assert.equal(dataWritingSpans("docs/tool.json", '{"description":"A fresh opener."}')[0]?.sentenceStart, true);
});

test("writing data: later-line-only edits retain their physical line in every multiline YAML style", () => {
  for (const [source, laterLine] of [
    ['description: |-\n  First line\n  later — edit.\n', 3],
    ['description: >-\n  First line\n  later — edit.\n', 3],
    ['description: First line\n  later — edit.\n', 2],
    ['description: "First line\n  later — edit."\n', 2],
    ["description: 'First line\n  later ''quoted'' — edit.'\n", 2],
  ] as const) {
    const changed = dataWritingSpans("docs/tool.yml", source).filter(span => span.line === laterLine);
    assert.equal(changed.length, 1);
    assert.ok(changed[0]?.text.includes("—"));
    assert.equal(changed[0]?.sentenceStart, undefined);
  }
});

test("writing data: escaped logical lines keep their real JSON or YAML source line", () => {
  const json = dataWritingSpans("docs/tool.json", '{"description":"First line\\nwrapped — line."}');
  assert.deepEqual(json.map(span => span.line), [1, 1]);
  assert.deepEqual(json.map(span => span.sentenceStart), [true, undefined]);
  assert.equal(json.map(span => span.text).join(""), "First line\nwrapped — line.");
  const yaml = dataWritingSpans("docs/tool.yml", 'description: "First line\\\n  wrapped \\u2014 line."\n');
  assert.deepEqual(yaml.map(span => span.line), [1, 2]);
  assert.deepEqual(yaml.map(span => span.sentenceStart), [true, undefined]);
  assert.equal(yaml[1]?.text.trim(), "wrapped — line.");
  assert.equal(yaml.map(span => span.text).join(""), "First linewrapped — line.");
});

test("writing data: CITATION.cff allows only three top-level authored fields", () => {
  const source = [
    'cff-version: 1.2.0', 'title: "A citation title"', 'abstract: |-', '  A useful abstract.',
    'message: "Please cite this work."', 'authors: [{name: "Preserved Person Name"}]',
    'keywords: ["Preserved Machine Keyword"]', 'url: https://example.invalid/a—b',
    'preferred-citation: {title: "Preserved Reference Title", description: "External Description"}',
  ].join("\n");
  assert.deepEqual(compact(dataWritingSpans("CITATION.cff", source)), [
    { line: 2, text: "A citation title", kind: "label" },
    { line: 4, text: "A useful abstract.", kind: "prose" },
    { line: 5, text: "Please cite this work.", kind: "prose" },
  ]);
  assert.deepEqual(dataWritingSpans("other.cff", source), []);
});

test("writing data: CRLF blocks and multiple YAML documents preserve real line origins", () => {
  const source = 'description: |-\r\n  First line\r\n  second — line.\r\n---\r\nhelp: "Another opener."\r\n';
  assert.deepEqual(dataWritingSpans("docs/tool.yml", source).map(span => span.line), [2, 3, 5]);
});


test("writing data: GitHub workflow step labels are authored while check and native identities are not", () => {
  const source = [
    'name: "Pinned Workflow Name"', 'on: push', 'jobs:', '  native_check:',
    '    name: "Pinned Required Check"', '    runs-on: ubuntu-latest', '    steps:',
    '      - name: "Prepare Build Artifacts"', '        id: Native_Step_ID',
    '        run: echo copied', '      - uses: actions/checkout@v4',
  ].join("\n");
  for (const path of [".github/workflows/ci.yml", ".github/workflows/build.ci.yml"]) assert.deepEqual(compact(dataWritingSpans(path, source)), [
    { line: 8, text: "Prepare Build Artifacts", kind: "label" },
  ]);
});

test("writing data: composite action step names require the explicit composite shape", () => {
  const source = 'name: "Visible action"\nruns:\n  using: composite\n  steps:\n    - name: "Prepare Build Artifacts"\n      id: MACHINE_ID\n      run: echo raw\n';
  assert.deepEqual(dataWritingSpans(".github/actions/build/action.yml", source).map(span => span.text), ["Visible action", "Prepare Build Artifacts"]);
  assert.deepEqual(dataWritingSpans(".github/actions/build/action.yml", source.replace("using: composite", "using: node20")).map(span => span.text), ["Visible action"]);
});

test("writing data: issue input and textarea placeholders are labels but prefills and field IDs are not", () => {
  const source = [
    'title: "[BUG] Native Prefill"', 'body:', '  - type: textarea', '    id: Native_Field_ID',
    '    attributes:', '      placeholder: "Describe The Problem"', '      value: "Preserved Prefilled Copy"',
    '  - type: input', '    attributes: {placeholder: "Version Details", value: "Machine Prefill"}',
    '  - type: markdown', '    attributes: {placeholder: "Not A Field Placeholder", value: "Read this guidance."}',
  ].join("\n");
  assert.deepEqual(compact(dataWritingSpans(".github/ISSUE_TEMPLATE/bug.yml", source)), [
    { line: 6, text: "Describe The Problem", kind: "label" },
    { line: 9, text: "Version Details", kind: "label" },
    { line: 11, text: "Read this guidance.", kind: "prose" },
  ]);
  assert.deepEqual(dataWritingSpans(".github/ISSUE_TEMPLATE/bug.yml", 'body: [{type: input, nested: {attributes: {placeholder: "Preserved Nested Payload"}}}]'), []);
});

test("writing data: GitHub interpolations retain only static label segments and real source lines", () => {
  const expression = "${{ format('}} {0} ''quoted''', matrix.Native_ID) }}";
  const name = "Prepare Build Artifacts " + expression + " for users";
  const source = 'jobs: {build: {steps: [{name: ' + JSON.stringify(name) + '}]}}';
  const spans = dataWritingSpans(".github/workflows/ci.yml", source);
  assert.ok(spans.some(span => span.text.includes("Prepare Build Artifacts")));
  assert.ok(spans.some(span => span.text.includes("for users")));
  assert.ok(spans.every(span => !/format|quoted|matrix|Native_ID/u.test(span.text)));
  assert.ok(spans.every(span => span.line === 1));
  assert.deepEqual(dataWritingSpans(".github/workflows/ci.yml", 'jobs: {build: {steps: [{name: "${{ matrix.Native_ID }}"}]}}'), []);
  assert.deepEqual(dataWritingSpans(".github/workflows/ci.yml", 'jobs: {build: {steps: [{name: "Before ${{ never_closed"}]}}'), []);
  assert.deepEqual(dataWritingSpans("docs/tool.json", JSON.stringify({ description: "Literal `${{` code example" })), []);
});

test("writing data: logical units retain inline spacing and never join separate scalar values", () => {
  const spans = dataWritingSpans("docs/tool.yml", 'description: |-\n  Set up **the** app\n  with its configuration.\nhelp: "Another value."\n');
  const first = spans.filter(span => span.line < 4);
  assert.ok(first.length >= 2);
  assert.ok(first[0]?.unit);
  assert.ok(first.every(span => span.unit === first[0]?.unit));
  assert.notEqual(first[0]?.unit, spans.at(-1)?.unit);
  assert.equal(first.map(span => span.text).join("").replace(/\s+/gu, " "), "Set up the app with its configuration.");
  assert.deepEqual([...new Set(first.map(span => span.line))], [2, 3]);
});


test("writing data: workflow dispatch and call descriptions are human copy only at native schema fields", () => {
  const source = [
    'name: "Pinned Workflow Name"', 'on:', '  workflow_dispatch:', '    inputs:', '      Native_Input_ID:',
    '        description: "Choose a deployment target."', '        default: "Preserved Machine Default"',
    '  workflow_call:', '    inputs:', '      audience:', '        description: "Explain the audience."',
    '    outputs:', '      result:', '        description: "Describe the result."', '        value: "${{ jobs.native.outputs.result }}"',
    'jobs: {native: {name: "Pinned Required Check", runs-on: ubuntu-latest, steps: [{id: Native_Step_ID, run: echo native}]}}',
  ].join("\n");
  assert.deepEqual(compact(dataWritingSpans(".github/workflows/call.yml", source)), [
    { line: 6, text: "Choose a deployment target.", kind: "prose" },
    { line: 11, text: "Explain the audience.", kind: "prose" },
    { line: 14, text: "Describe the result.", kind: "prose" },
  ]);
});

test("writing data: workflow descriptions do not broaden to defaults or unsupported event fields", () => {
  const source = [
    'description: "Preserved Workflow Identity"',
    'on:', '  push: {inputs: {branch: {description: "Preserved Machine Context"}}}',
    '  workflow_dispatch: {outputs: {result: {description: "Not A Dispatch Output"}}, inputs: {target: {default: {description: "Preserved Default Payload"}, required: true}}}',
    'jobs: {build: {description: "Preserved Job Context", name: "Pinned Check Name", steps: [{id: Native_Step_ID, env: {description: "Preserved Environment"}, run: echo native}]}}',
  ].join("\n");
  assert.deepEqual(dataWritingSpans(".github/workflows/call.yml", source), []);
});
