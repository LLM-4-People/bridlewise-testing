import samples from "./markup-samples.json" with { type: "json" };
import assert from "node:assert/strict";
import { test } from "node:test";

import { extractMarkdown, extractMarkdownWriting } from "../../../../shared/markdown.ts";
import { findingsForSpans, writingMatcher } from "../../../../shared/writing/policy.ts";
import { markdownWritingSpans } from "../../../scripts/verification/writing-markdown.ts";

function findings(source: string, lines?: readonly number[]) {
  return findingsForSpans(markdownWritingSpans("docs/guide.md", source), writingMatcher(), lines && new Set(lines));
}

test("Front matter, Markdown and HTML retain their source lines", () => {
  const source = [
    "---", 'title: "Guide For Contributors"', "layout: default", "---",
    "# Using the CLI", "", '<section><h2>Check Run Details</h2></section>',
    "", 'Read the <a href="/Title-Case/">instructions</a> before submitting.',
    "", '## Review <em>the</em> change', "", '<img src="/Title-Case" alt="Open The Guide">',
  ].join("\r\n");
  assert.deepEqual(findings(source), [
    {line: 2, rule: "writing_sentence_case"},
    {line: 7, rule: "writing_sentence_case"},
    {line: 13, rule: "writing_sentence_case"},
  ]);
  assert.deepEqual(findings(source, [9, 11]), []);
});

test("HTML examples in fences, inline code and ordinary quotations keep their literal text", () => {
  const source = [
    "# Embed HTML", "", "~~~html", '<button aria-label="Open The App">Run — now</button>', "~~~",
    "", 'Use `<button>Run — now</button>` in this example.',
    "", '> <h2>Quoted Title — literal</h2>', "", '<button>Run — now</button>',
  ].join("\n");
  assert.deepEqual(findings(source), [{line: 11, rule: "writing_em_dash"}]);
});

test("Inline HTML in a heading preserves grammatical position and each changed line", () => {
  const source = ["## Review <strong>The</strong> change", "",
    "## <code>git</code> commands", "", '<span role="heading">View The Report</span>', "",
    'Read <a href="/docs/" title="View All Guides">the instructions</a>.'].join("\n");
  assert.deepEqual(findings(source), [
    {line: 1, rule: "writing_sentence_case"},
    {line: 5, rule: "writing_sentence_case"},
    {line: 7, rule: "writing_sentence_case"},
  ]);
});

test("The homepage format keeps Markdown prose, HTML sections and generated expressions separate", () => {
  const source = ["---", "layout: default", "---", "# View the guide", "",
    '<section class="hero">', '  <h2>Getting Started</h2>', "",
    samples.markdown.templateParagraph, "</section>",
    "", "## Use the examples", "", "The argument `<path>` accepts a filename."].join("\n");
  assert.deepEqual(findings(source), [
    {line: 7, rule: "writing_sentence_case"}, {line: 9, rule: "writing_em_dash"},
  ]);
});

test("Empty front matter ends before the next heading and thematic break", () => {
  const source = ["---", "---", "# Check Run Details", "", "---", "The example ends."].join("\n");
  assert.deepEqual(findings(source), [{line: 3, rule: "writing_sentence_case"}]);
});

test("Implicitly closed literal elements keep quoted text outside the rule", () => {
  for (const element of ["q", "pre"]) assert.deepEqual(findings(`<${element}>A quoted source — with a dash`), []);
  assert.deepEqual(findings("<template><h2>Open The App</h2></template>"), [{line: 1, rule: "writing_sentence_case"}]);
  assert.deepEqual(findings("## Open<br>More"), [{line: 1, rule: "writing_sentence_case"}]);
});

test("An unterminated raw text element reports a location without including its contents", () => {
  for (const element of ["script", "style", "textarea", "title", "template"]) {
    assert.throws(() => findings(`One paragraph.\n\n<${element}>Private sample text`),
      { name: "SyntaxError", message: "Unclosed HTML element in Markdown at line 3" });
  }
});


test("Wrapped list prose is one sentence while terminal punctuation retains its source line", () => {
  assert.deepEqual(findings("- A reproduced bug needs a regression test that fails before the fix and\n  passes after it when a test is feasible."), []);
  const source = "- Run the tests.\n  review the results.";
  assert.deepEqual(findings(source), [{ line: 2, rule: "writing_sentence_case" }]);
  // A change to the period can introduce a new sentence before existing text.
  assert.deepEqual(findings(source, [1]), [{ line: 1, rule: "writing_sentence_case" }]);
  assert.deepEqual(findings(source + "\n  A separate line.", [3]), []);
  assert.deepEqual(findings(source, [2]), [{ line: 2, rule: "writing_sentence_case" }]);
  assert.deepEqual(findings("- First paragraph.\n\n  second paragraph."), [{ line: 3, rule: "writing_sentence_case" }]);
  assert.deepEqual(findings("- First paragraph.\n  - second child item."), [{ line: 2, rule: "writing_sentence_case" }]);
});

test("Ordered-list continuation keeps literal code despite adjacent emphasis markers", () => {
  const source = ["1. The guard checks only the `<style>` block. **18 literal",
    "   colours** live in `src/cockpit/**`, outside `<style>`."].join("\n");
  assert.deepEqual(findings(source), []);
});

test("Broken Liquid in code and quotations cannot interrupt authored Markdown", () => {
  const source = ["Use `{{ unfinished` as literal syntax.", "", "~~~liquid", "{% unfinished", "~~~", "",
    "> {{ unfinished", "", "Read the guide."].join("\n");
  assert.deepEqual(findings(source), []);
});

test("A list's indented child table preserves label semantics instead of becoming pipe prose", () => {
  const source = ["- Intro", "  | First Name | Value |", "  | --- | --- |", "  | A | B |"].join("\n");
  assert.deepEqual(findings(source), [{ line: 2, rule: "writing_sentence_case" }]);
});

test("Inline formatting preserves real spaces and complete authored phrases", () => {
  assert.deepEqual(findings("## **Run** **Checks**"), [{ line: 1, rule: "writing_sentence_case" }]);
  assert.deepEqual(findings("## **Run** **checks**"), []);
  assert.deepEqual(findings("**It** **is** **important** to note that the tests passed."), [{ line: 1, rule: "writing_formulaic_phrase" }]);
  assert.equal(extractMarkdownWriting("## **Run**Checks").map(span => span.text).join(""), "RunChecks");
  assert.equal(extractMarkdownWriting("## Run**Checks**").map(span => span.text).join(""), "RunChecks");
});

test("Indented block code preserves literal specimens while paragraph soft wraps remain prose", () => {
  assert.deepEqual(findings("Read the guide.\n\n    printf 'A — B'\n\nAfter the example."), []);
  assert.deepEqual(findings("Read the guide.\n    A — B"), [{ line: 2, rule: "writing_em_dash" }]);
  for (const source of ["    - literal — text", "\t--- — text", "\t> literal — text", " \t{{ unfinished"]) assert.deepEqual(findings(source), []);
});

test("Chosen fence width protects shorter fence and reference specimens", () => {
  const source = ["````", "```", "[hidden]: https://hidden.example/", "<style>Literal — text</style>", "`````", "",
    "[guide]: https://guide.example/", "", "Read [guide]."].join("\n");
  assert.deepEqual(findings(source), []);
  assert.deepEqual(extractMarkdown(source).links, [{ target: "https://guide.example/", line: 7 }]);
  assert.deepEqual(findings(["~~~~", "~~~", "Literal — text", "~~~~~", "Read the guide."].join("\n")), []);
});

test("Only site templates interpret Liquid delimiters", () => {
  const prose = "The template starts with {{ and ends later.";
  for (const path of ["README.md", "docs/plain.md"]) {
    assert.doesNotThrow(() => markdownWritingSpans(path, prose));
    assert.doesNotThrow(() => markdownWritingSpans(path, "<p>" + prose + "</p>"));
  }
  const template = "---\nlayout: default\n---\n" + prose;
  assert.throws(() => markdownWritingSpans("docs/template.md", template), SyntaxError);
  const raw = ["---", "layout: default", "---", "{% raw %}", "<p>Literal {{ opener</p>", "{% endraw %}"].join("\n");
  assert.doesNotThrow(() => markdownWritingSpans("docs/template.md", raw));
  assert.doesNotThrow(() => markdownWritingSpans("docs/template.md", "---\nlayout: default\n---\nUse `{{` to start an expression."));
});
