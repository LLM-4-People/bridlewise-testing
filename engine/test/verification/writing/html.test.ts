import assert from "node:assert/strict";
import { test } from "node:test";

import { htmlWritingSpans, isWritingTemplateSource, maskWritingTemplates, writingTemplateRanges } from "../../../scripts/verification/writing-html.ts";

test("HTML authorship includes visible labels, accessible attributes, titles and localized literal text", () => {
  const source = [
    "<!doctype html>",
    '<html lang="fr"><head><title>Build &amp; review</title></head>',
    "<body>",
    '<button aria-label="Open&#32;project" title="Next action"><span>Open</span> project</button>',
    '<img src="https://example.invalid/MACHINE_DATA" alt="Project preview">',
    '<input type="submit" value="Save changes" name="MACHINE_NAME">',
    '<input type="text" value="MACHINE_DATA" class="MACHINE_CLASS" data-label="MACHINE_DATA">',
    '<p lang="fr">Afficher le projet.</p>',
    '<div role="heading">Project settings</div>',
    '<trans>Authored fallback</trans>',
    "</body></html>",
  ].join("\n");
  const spans = htmlWritingSpans("page.html", source);
  assert.deepEqual(spans.filter((span) => !span.opaque && /\p{L}/u.test(span.text)).map(({ line, text, kind }) => ({ line, text: text.trim(), kind })), [
    { line: 2, text: "Build & review", kind: "label" },
    { line: 4, text: "Open project", kind: "label" },
    { line: 4, text: "Next action", kind: "label" },
    { line: 4, text: "Open project", kind: "label" },
    { line: 5, text: "Project preview", kind: "label" },
    { line: 6, text: "Save changes", kind: "label" },
    { line: 8, text: "Afficher le projet.", kind: "prose" },
    { line: 9, text: "Project settings", kind: "label" },
    { line: 10, text: "Authored fallback", kind: "prose" },
  ]);
  assert.ok(spans.every((span) => span.decoded === true));
  assert.ok(spans.every((span) => !span.text.includes("MACHINE")));
});

test("HTML literal and quoted-data regions do not become authored prose", () => {
  const source = [
    "<p>Keep this.</p>",
    '<script>const label = "Script data";</script>',
    '<pre title="Quoted title">Preformatted data</pre>',
    "<code>Code data</code><kbd>Keyboard data</kbd><samp>Sample data</samp>",
    "<blockquote>Recorded human statement</blockquote><q>Quoted words</q><cite>Quoted source</cite>",
    "<textarea>External human input</textarea>",
    '<a href="https://example.invalid/NOT_PROSE">Open project</a>',
    "<p>https://example.invalid/NOT_PROSE?value=MACHINE_DATA</p>",
  ].join("\n");
  const spans = htmlWritingSpans("include.html", source);
  assert.deepEqual(spans.filter((span) => !span.opaque && /\p{L}/u.test(span.text)).map(({ line, text, kind }) => ({ line, text: text.trim(), kind })), [
    { line: 1, text: "Keep this.", kind: "prose" },
    { line: 7, text: "Open project", kind: "label" },
  ]);
  assert.ok(spans.some((span) => span.opaque === true));
  assert.ok(spans.filter((span) => span.opaque === true).every((span) => span.text === ""));
  assert.ok(spans.every((span) => !/Recorded human|Code data|NOT_PROSE/u.test(span.text)));
});

test("entities decode once and entity newlines do not create physical source lines", () => {
  const spans = htmlWritingSpans("entities.html", "<p>First&#10;second &amp;mdash; &mdash;\nActual second line &amp;amp;.</p>");
  assert.deepEqual(spans.map(({ line, text, decoded, sentenceStart }) => ({ line, text, decoded, sentenceStart })), [
    { line: 1, text: "First\nsecond &mdash; —", decoded: true, sentenceStart: true },
    { line: 2, text: "\nActual second line &amp;.", decoded: true, sentenceStart: undefined },
  ]);
  const labels = htmlWritingSpans("attributes.html", '<button aria-label="First&#10;Second\nPhysical&#32;third">Open</button>');
  assert.deepEqual(labels.map(({ line, text }) => ({ line, text })), [
    { line: 1, text: "First\nSecond" },
    { line: 2, text: "\nPhysical third" },
    { line: 2, text: "Open" },
  ]);
  assert.deepEqual(htmlWritingSpans("carriage.html", "<p>First\rSecond</p>").map(({ line, text }) => ({ line, text })), [
    { line: 1, text: "First\nSecond" },
  ]);
});

test("inline formatting joins visible words without joining distinct authored paragraphs", () => {
  const source = "<section><p>Not<span> </span><em>just</em> a <strong>tool</strong>.</p><p>Another paragraph.</p></section>";
  assert.deepEqual(htmlWritingSpans("paragraphs.html", source).map(({ text, sentenceStart }) => ({ text, sentenceStart })), [
    { text: "Not just a tool.", sentenceStart: true },
    { text: "Another paragraph.", sentenceStart: true },
  ]);
  const wrapped = htmlWritingSpans("wrapped.html", "<p>First physical line\nContinuation text.</p>");
  assert.equal(wrapped[0]?.sentenceStart, true);
  assert.equal(wrapped[1]?.sentenceStart, undefined);
  const inline = htmlWritingSpans("inline.html", '<p>Read <a href="/help">the instructions</a> before starting.</p><h2>Setup <strong>the</strong> app</h2>');
  assert.deepEqual(inline.map(({ text, kind }) => ({ text, kind })), [
    { text: "Read the instructions before starting.", kind: "prose" },
    { text: "Setup the app", kind: "label" },
  ]);
  const heading = htmlWritingSpans("heading.html", "<h2>Getting\n<strong>Started</strong></h2>");
  assert.equal(heading[0]?.unit, heading[1]?.unit);
  assert.equal(heading[0]?.sentenceStart, true);
  assert.equal(heading[1]?.sentenceStart, undefined);
  assert.deepEqual(htmlWritingSpans("anonymous.html", '<div>Read <a href="/help">the instructions</a> before starting.</div>').map(({ text, kind }) => ({ text, kind })), [
    { text: "Read the instructions before starting.", kind: "prose" },
  ]);
});

test("Liquid code is masked without removing adjacent markup or source newlines", () => {
  const source = '<p>Hello {{ user.name }} world.</p>\n{% if account %}<button title="Open {{ project.id }} now">Open project</button>{% endif %}';
  const masked = maskWritingTemplates(source);
  assert.equal(masked.length, source.length);
  assert.deepEqual([...masked.matchAll(/\n/gu)].map((match) => match.index), [...source.matchAll(/\n/gu)].map((match) => match.index));
  assert.ok(masked.includes("<button"));
  assert.ok(!masked.includes("user.name") && !masked.includes("project.id") && !masked.includes("if account"));
  assert.deepEqual(htmlWritingSpans("docs/_includes/liquid.html", source).map(({ line, text }) => ({ line, text: text.replace(/\s+/gu, " ") })), [
    { line: 1, text: "Hello world." },
    { line: 2, text: "Open now" },
    { line: 2, text: "Open project" },
  ]);
  assert.equal(maskWritingTemplates('<p>{{ "}}" }}Authored text.</p>').replace(/ +/gu, " "), "<p> Authored text.</p>");
});

test("Liquid raw and comment blocks retain their actual template semantics", () => {
  const raw = "{% raw %}<p>Literal {{ name }} and {% incomplete text.</p>{% endraw %}";
  assert.deepEqual(htmlWritingSpans("docs/_includes/raw.html", raw).map((span) => span.text), ["Literal {{ name }} and {% incomplete text."]);
  const comment = "{% comment %}<h1>External data {{ incomplete</h1>{% endcomment %}<p>Authored text.</p>";
  assert.deepEqual(htmlWritingSpans("docs/_includes/comment.html", comment).map((span) => span.text), ["Authored text."]);
  for (const source of ["<p>{{ unfinished</p>", "{% raw %}<p>Missing terminator</p>", "{% comment %}Missing terminator"]) {
    assert.throws(() => htmlWritingSpans("docs/_includes/invalid-template.html", source), /Unclosed Liquid writing template/u);
  }
});

test("HTML comments reuse Markdown authorship and preserve comment-body physical lines", () => {
  const source = [
    "<section>",
    "<!--",
    "Authored explanation.",
    "",
    "> External quote — KEEP EXACT.",
    "",
    "`machine — DATA`",
    "-->",
    "<p>Visible text.</p>",
    "</section>",
  ].join("\n");
  assert.deepEqual(htmlWritingSpans("comments.html", source).map(({ line, text, opaque }) => ({ line, text, opaque })), [
    { line: 3, text: "Authored explanation.", opaque: undefined },
    { line: 7, text: "", opaque: true },
    { line: 9, text: "Visible text.", opaque: undefined },
  ]);
});

test("HTML inline literal words remain opaque parts of their actual heading unit", () => {
  const leading = htmlWritingSpans("leading.html", "<h2><code>git</code> commands</h2>");
  assert.deepEqual(leading.map(({ text, opaque, kind, sentenceStart }) => ({ text, opaque, kind, sentenceStart })), [
    { text: "", opaque: true, kind: "label", sentenceStart: undefined },
    { text: " commands", opaque: undefined, kind: "label", sentenceStart: undefined },
  ]);
  assert.equal(leading[0]?.unit, leading[1]?.unit);
  const middle = htmlWritingSpans("middle.html", "<h2>Run <kbd>git status</kbd> now</h2>");
  assert.equal(middle.map((span) => span.opaque ? "WORD" : span.text).join(""), "Run WORD now");
  assert.ok(middle.every((span) => span.unit === middle[0]?.unit));
});

test("HTML soft wraps and empty continuation parts concatenate verbatim in one prose unit", () => {
  const spans = htmlWritingSpans("wrapped-filler.html", "<p>It is important to\n\nnote the result.</p>");
  assert.equal(spans.map((span) => span.text).join(""), "It is important to\n\nnote the result.");
  assert.deepEqual(spans.map((span) => span.line), [1, 2, 3]);
  assert.ok(spans.every((span) => span.unit === spans[0]?.unit));
});

test("HTML optional end tags and implied table containers retain authored text", () => {
  assert.deepEqual(htmlWritingSpans("list.html", "<ul><li>First item<li>Second item</ul>").map((span) => span.text), ["First item", "Second item"]);
  assert.deepEqual(htmlWritingSpans("table.html", "<table><tr><td>Cell text</td></tr></table>").map((span) => span.text), ["Cell text"]);
  assert.deepEqual(htmlWritingSpans("title.html", "<title>Fish &lt;em&gt; only</title>").map((span) => span.text), ["Fish <em> only"]);
});

test("malformed HTML is an explicit bounded refusal rather than an empty result", () => {
  for (const source of ['<button title="Open>Text</button>', '<p title="one" title="two">Text</p>']) {
    assert.throws(() => htmlWritingSpans("broken.html", source), (error: unknown) => error instanceof SyntaxError
      && /^broken\.html:1: HTML writing parse failed \([a-z-]+\)$/u.test(error.message));
  }
});

test("the documentation and site navigation retain labels around exclusive Liquid attributes", () => {
  const cases = [
    ["docs/_includes/docs-nav.html", '<nav aria-label="Documentation">{% for link in section.links %}<a href="{{ link.path | relative_url }}"{% if page.url == link.path %} aria-current="page"{% elsif link.path != "/" and page.url contains link.path %} aria-current="true"{% endif %}>Read docs</a>{% endfor %}</nav>', ["Documentation", "Read docs"]],
    ["docs/_layouts/default.html", '<nav aria-label="Primary">{% for item in site.data.navigation.primary %}<a href="{{ item.path | relative_url }}"{% if page.url == item.path %} aria-current="page"{% elsif item.path != "/" and page.url contains item.path %} aria-current="true"{% endif %}>Explore</a>{% endfor %}<button aria-label="Search docs">Search <kbd>/</kbd></button></nav>', ["Primary", "Explore", "Search docs", "Search"]],
  ] as const;
  for (const [path, source, expected] of cases) {
    const labels = htmlWritingSpans(path, source).filter((span) => span.kind === "label" && !span.opaque && /\p{L}/u.test(span.text));
    assert.deepEqual(labels.map((span) => span.text.trim()), expected);
  }
});

test("every exclusive authored attribute keeps its own parser value and physical line", () => {
  const source = [
    '<button title="Stable help"',
    '{% if compact %} aria-label="Open task"',
    '{% elsif archived %} aria-label="Read archive"',
    '{% else %} aria-label="Review changes"',
    '{% endif %}>Continue</button>',
    '<p>Other authored prose.</p>',
  ].join("\n");
  assert.deepEqual(htmlWritingSpans("alternatives.html", source, { templates: true }).filter((span) => /\p{L}/u.test(span.text)).map(({ line, text }) => [line, text.trim()]), [
    [1, "Stable help"], [2, "Open task"], [3, "Read archive"], [4, "Review changes"], [5, "Continue"], [6, "Other authored prose."],
  ]);
  const input = '<input {% if editable %}type="text"{% else %}type="submit"{% endif %} value="Send task">';
  assert.deepEqual(htmlWritingSpans("input-alternatives.html", input, { templates: true }).map((span) => span.text), ["Send task"]);
});

test("static, same-arm and independent conditional duplicates remain parse failures", () => {
  const sources = [
    '<a aria-current="page" aria-current="true">Read docs</a>',
    '<a aria-current="page"{% if active %} aria-current="true"{% else %} title="Help"{% endif %}>Read docs</a>',
    '<a {% if active %}aria-label="First" aria-label="Second"{% else %}aria-label="Third"{% endif %}>Read docs</a>',
    '<a {% if first %}aria-current="page"{% endif %}{% if second %} aria-current="true"{% endif %}>Read docs</a>',
  ];
  for (const source of sources) assert.throws(() => htmlWritingSpans("duplicate.html", source, { templates: true }), SyntaxError);
});

test("nested conditional attribute alternatives refuse when exclusivity is not proven", () => {
  const source = '<a {% if outer %}{% if inner %}aria-current="page"{% else %}aria-current="true"{% endif %}{% else %}aria-current="false"{% endif %}>Read docs</a>';
  assert.throws(() => htmlWritingSpans("nested.html", source, { templates: true }), /HTML writing conditional attributes are unsupported/u);
});

test("Liquid source ranges come from the masking scanner without entering raw or comment bodies", () => {
  const source = '{{ item | jsonify }}{% unless forloop.last %},{% endunless %}{% raw %}{{ literal }}{% endraw %}{% comment %}{% if hidden %}{% endcomment %}';
  const ranges = writingTemplateRanges(source);
  assert.deepEqual(ranges.map((range) => range.kind), ["output", "tag", "tag", "tag", "literal", "tag", "tag", "literal", "tag"]);
  assert.deepEqual(ranges.filter((range) => range.kind === "tag").map((range) => range.tagName), ["unless", "endunless", "raw", "endraw", "comment", "endcomment"]);
  assert.deepEqual(ranges.filter((range) => range.kind === "literal").map((range) => [range.tagName, source.slice(range.start, range.end)]), [["raw", "{{ literal }}"], ["comment", "{% if hidden %}"]]);
  assert.ok(ranges.every((range, index) => index === 0 || ranges[index - 1]!.end <= range.start));
  assert.throws(() => writingTemplateRanges("{{ unfinished"), SyntaxError);
});

test("Liquid scope follows the real site source and original front matter", () => {
  const front = "---\nlayout: default\n---\n<p>Authored page.</p>";
  assert.equal(isWritingTemplateSource("./docs/_includes/nav.html", ""), true);
  assert.equal(isWritingTemplateSource("docs/_layouts/default.html", ""), true);
  assert.equal(isWritingTemplateSource("docs/guide.md", front), true);
  // The site builder wraps plain Markdown bodies as raw despite adding a header.
  assert.equal(isWritingTemplateSource("docs/guide.md", "A plain Markdown page."), false);
  assert.equal(isWritingTemplateSource("docs/search.json", front), true);
  assert.equal(isWritingTemplateSource("docs/assets/example.html", ""), false);
  assert.equal(isWritingTemplateSource("index.html", front), false);
  assert.equal(isWritingTemplateSource("docs/../index.html", front), false);
});

test("ordinary Vite HTML preserves literal template openers while genuine Liquid stays strict", () => {
  const source = "<pre>Type {{ to start a placeholder.</pre><p>Read help.</p>";
  for (const path of ["index.html", "src/demo/index.html"]) {
    assert.deepEqual(htmlWritingSpans(path, source).filter((span) => /\p{L}/u.test(span.text)).map((span) => span.text), ["Read help."]);
  }
  assert.throws(() => htmlWritingSpans("docs/_includes/example.html", source), /Unclosed Liquid writing template/u);
  assert.deepEqual(htmlWritingSpans("docs/_includes/example.html", source, { templates: false }).filter((span) => /\p{L}/u.test(span.text)).map((span) => span.text), ["Read help."]);
  assert.throws(() => htmlWritingSpans("index.html", source, { templates: true }), /Unclosed Liquid writing template/u);
});

test("inline CSS uses the shared helper with physical HTML locations", () => {
  const source = [
    "<div>",
    '<p style="color: red;',
    'text-transform: uppercase">Visible text.</p>',
    "<style>",
    "em { text-transform: uppercase; }",
    "</style>",
    "</div>",
  ].join("\n");
  const styles = htmlWritingSpans("styles.html", source).filter((span) => span.kind === "case-style");
  assert.deepEqual(styles.map((span) => span.line), [3, 5]);
  const thirdLine = htmlWritingSpans("wrapped-style.html", ['<p style="color: red;', 'opacity: 1;', 'text-transform: uppercase">Read.</p>'].join("\n"));
  assert.deepEqual(thirdLine.filter((span) => span.kind === "case-style").map((span) => span.line), [3]);
  const entityNewline = htmlWritingSpans("style-entity.html", '<p style="color: red;&#10;text-transform: uppercase">Visible text.</p>');
  assert.deepEqual(entityNewline.filter((span) => span.kind === "case-style").map((span) => span.line), [1]);
});

test("Document layout whitespace preserves the title and body locations", () => {
  const source = ["<!doctype html>", "<html><head><title>Project status</title>", "</head>",
    "<body><h2>Recent runs</h2></body>", "</html>"].join("\n");
  const labels = htmlWritingSpans("index.html", source).filter(span => span.kind === "label");
  assert.deepEqual(labels.map(span => [span.line, span.text]), [[2, "Project status"], [4, "Recent runs"]]);
});


test("Only a compatible button input type makes its value a label", () => {
  const path = "docs/_includes/control.html";
  const read = (source: string) => htmlWritingSpans(path, source).map((span) => span.text);
  const alternatives = '<input {% if mode %}type="text" value="recorded—text"{% else %}type="submit" value="Send task"{% endif %}>';
  assert.deepEqual(read(alternatives), ["Send task"]);
  assert.deepEqual(read('<input {% if mode %}value="recorded—text"{% else %}type="submit"{% endif %}>'), []);
  assert.deepEqual(read('<input type="submit" {% if mode %}value="Send task"{% else %}value="Send now"{% endif %}>'), ["Send task", "Send now"]);
});
