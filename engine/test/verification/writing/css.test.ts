import samples from "./markup-samples.json" with { type: "json" };
import assert from "node:assert/strict";
import test from "node:test";

import { extractMarkdownWriting } from "../../../../shared/markdown.ts";
import { findingsForSpans, writingMatcher } from "../../../../shared/writing/policy.ts";
import { cssWritingSpans } from "../../../scripts/verification/writing-css.ts";
import { svelteWritingSpans } from "../../../scripts/verification/writing-svelte.ts";
import { htmlWritingSpans } from "../../../scripts/verification/writing-html.ts";
import { sourceViewOf } from "../../../scripts/verification/source-view.ts";
import { InputError } from "../../../src/kernel/errors.ts";

test("CSS comments reuse Markdown exclusions and retain physical lines", () => {
  const source = [
    "/* Authored opening.",
    "",
    "> Quoted example.",
    "",
    "`text-transform: uppercase;`",
    "",
    "```css",
    ".ignored { text-transform: uppercase; }",
    "```",
    "",
    "Useful closing. */",
    '.label { color: var(--ink); }',
  ].join("\n");
  const spans = cssWritingSpans("labels.css", source);
  assert.ok(spans.some((span) => span.kind === "prose" && span.text.includes("Authored opening.")));
  assert.ok(spans.some((span) => span.kind === "prose" && span.text.includes("Useful closing.") && span.line === 11));
  assert.ok(spans.every((span) => !span.text.includes("Quoted example") && !span.text.includes("text-transform")));
});

test("only generated content strings become labels, never tokens, selectors or font names", () => {
  const source = [
    ':root { --machine-label: "MACHINE_LABEL"; }',
    '[data-state="DONE"] { font-family: "SYSTEM_FACE"; background: url("asset.svg"); }',
    '.notice::before { content: "Review next" / "Fallback text"; }',
  ].join("\n");
  assert.deepEqual(cssWritingSpans("labels.css", source), [
    { line: 3, text: "Review next", kind: "label", decoded: true },
    { line: 3, text: "Fallback text", kind: "label", decoded: true },
  ]);
});

test("CSS string decoding preserves visible escapes and literal HTML entity spellings", () => {
  const spans = cssWritingSpans("labels.css", samples.css.escapedContent);
  assert.deepEqual(spans.map((span) => [span.text, span.kind, span.decoded]), [
    ["Wait—proceed", "label", true],
    [samples.css.namedDash, "label", true],
  ]);
});

test("uppercase extraction uses decoded declaration tokens and original declaration text", () => {
  const source = String.raw`/* text-transform: uppercase; is an example here. */
.label::before { content: "text-transform: uppercase"; }
:root { --text-transform: uppercase; }
.label { text-transform: "uppercase"; }
.fallback { text-transform: var(--machine-case, uppercase); }
.real { t\65xt-transform: full-width \75ppercase !important; }`;
  const spans = cssWritingSpans("labels.css", source).filter((span) => span.kind === "case-style");
  assert.deepEqual(spans, [
    { line: 5, text: "text-transform: var(--machine-case, uppercase)", kind: "case-style" },
    { line: 6, text: String.raw`t\65xt-transform: full-width \75ppercase !important`, kind: "case-style" },
  ]);
});

test("first-letter-only transforms are excluded while mixed whole-label selectors remain covered", () => {
  const source = String.raw`.one::first-letter, .two:first\2d letter { text-transform: uppercase; }
.one::first-letter, .button { text-transform: uppercase; }
.label:not(.first-letter) { text-transform: UPPERCASE; }
@font-face { font-family: "SYSTEM_FACE"; text-transform: uppercase; }`;
  const spans = cssWritingSpans("labels.css", source).filter((span) => span.kind === "case-style");
  assert.deepEqual(spans.map((span) => [span.line, span.text]), [
    [2, "text-transform: uppercase"],
    [3, "text-transform: UPPERCASE"],
  ]);
});

test("nested CSS maps style fragments back to the host's physical source lines", () => {
  const css = '/* Reader-facing explanation. */\r\n@media (width > 20rem) {\r\n  .label { text-transform: uppercase; content: "Continue now"; }\r\n}';
  const host = `<section>Example</section>\r\n<style>\r\n${css}\r\n</style>`;
  const offset = host.indexOf(css);
  const view = sourceViewOf(host, "Example.svelte");
  const spans = cssWritingSpans("Example.svelte", css, { offset, lineAt: (at) => view.lineAt(at) });
  assert.ok(spans.some((span) => span.kind === "prose" && span.line === 3));
  assert.deepEqual(spans.filter((span) => span.kind !== "prose").map((span) => [span.kind, span.line]), [["case-style", 5], ["label", 5]]);
});

test("CSS strings and comments do not create delimiter-balance false positives", () => {
  const spans = cssWritingSpans("labels.css", '.notice::before { content: "{[("; } /* }]) */');
  assert.ok(spans.some((span) => span.kind === "label" && span.text === "{[("));
});

test("incomplete and recovered CSS refuses instead of returning an empty extraction", () => {
  for (const source of [
    ".label { text-transform: uppercase;",
    '.label { content: "unfinished\n }',
    ".label[ { text-transform: uppercase; }",
    "/* unfinished",
    ".label { color red; }",
  ]) {
    assert.throws(() => cssWritingSpans("invalid.css", source), (error: unknown) =>
      error instanceof InputError && error.code === "writing_css_parse_failed" && error.message.length < 260);
  }
});

test("fragment offsets cannot silently use a local-only line mapper", () => {
  assert.throws(() => cssWritingSpans("Example.svelte", ".label {}", { offset: 30 }), (error: unknown) =>
    error instanceof InputError && error.code === "writing_css_offset_invalid");
});


test("style attributes use the real declaration-list context and full source offsets", () => {
  const css = 'text-transform: uppercase;\ncontent: var(--notice, "Continue now");';
  const host = `<button\nstyle='${css}'>Continue</button>`;
  const view = sourceViewOf(host, "Example.svelte");
  const spans = cssWritingSpans("Example.svelte", css, {
    context: "declarationList", offset: host.indexOf(css), lineAt: (at) => view.lineAt(at),
  });
  assert.deepEqual(spans, [
    { kind: "case-style", text: "text-transform: uppercase", line: 2 },
    { kind: "label", text: "Continue now", line: 3, decoded: true },
  ]);
});

test("nested var fallback values stay visible without parsing machine declarations", () => {
  const css = ':root { --machine-label: { nested: "TOKEN_LABEL" }; }\n.label { text-transform: var(--case, var(--other, uppercase)); content: var(--label, "Read next"); }';
  const spans = cssWritingSpans("labels.css", css);
  assert.deepEqual(spans, [
    { kind: "case-style", text: "text-transform: var(--case, var(--other, uppercase))", line: 2 },
    { kind: "label", text: "Read next", line: 2, decoded: true },
  ]);
});

test("CSS comments keep Markdown text and opaque pieces verbatim in separate units", () => {
  const body = '\nUseful `literal code` words.\n';
  const first = `/*${body}*/`;
  const source = `${first}\n.label {}\n${first}`;
  const authored = extractMarkdownWriting(body);
  const spans = cssWritingSpans("labels.css", source);
  const groups = [spans.slice(0, authored.length), spans.slice(authored.length)];
  assert.equal(spans.length, authored.length * 2);
  assert.ok(authored.some((span) => span.opaque === true));
  for (const group of groups) {
    assert.deepEqual(group.map(({ text, opaque }) => ({ text, opaque })), authored.map(({ text, opaque }) => ({ text, opaque })));
    assert.ok(group.every((span) => span.unit?.startsWith("css-comment:")));
  }
  const firstUnits = new Set(groups[0]!.map((span) => span.unit));
  assert.ok(groups[1]!.every((span) => !firstUnits.has(span.unit)));
});


test("whole-label case transforms include capitalize and lowercase while none and first-letter stay excluded", () => {
  const css = '.heading { text-transform: capitalize; }\n.name { text-transform: LOWERCASE; }\n.unchanged { text-transform: none; }\n.letter::first-letter { text-transform: capitalize; }\n.letter:first-letter { text-transform: lowercase; }\n.letter::first-letter, .heading { text-transform: capitalize; }';
  assert.deepEqual(cssWritingSpans("labels.css", css), [
    { kind: "case-style", text: "text-transform: capitalize", line: 1 },
    { kind: "case-style", text: "text-transform: LOWERCASE", line: 2 },
    { kind: "case-style", text: "text-transform: capitalize", line: 6 },
  ]);
});


test("a newly introduced case-transform value is reported on its own physical line", () => {
  const source = '.badge { text-transform:\n uppercase; }';
  const spans = cssWritingSpans("labels.css", source);
  const matcher = writingMatcher({ names: [], filler: [] });
  assert.deepEqual(findingsForSpans(spans, matcher, new Set([2])), [{ line: 2, rule: "writing_forced_case" }]);
  assert.deepEqual(findingsForSpans(spans, matcher, new Set([1])), [{ line: 1, rule: "writing_forced_case" }]);
});

test("escaped physical CSS newlines keep visible text and added-line findings at their origins", () => {
  for (const newline of ["\n", "\r\n"]) {
    const source = '.badge::before { content: "Continue\\' + newline + '—now"; }';
    const spans = cssWritingSpans("labels.css", source);
    assert.deepEqual(spans.map((span) => [span.text, span.line]), [["Continue", 1], ["—now", 2]]);
    assert.equal(spans.map((span) => span.text).join(""), "Continue—now");
    assert.equal(spans[0]!.unit, spans[1]!.unit);
    assert.deepEqual(findingsForSpans(spans, writingMatcher({ names: [], filler: [] }), new Set([2])),
      [{ line: 2, rule: "writing_em_dash" }]);
  }
});

test("a CSS hex escape owns its source line even when its trailing whitespace is a newline", () => {
  const source = '.badge::before { content: "Continue\\2014\nnow"; }';
  const spans = cssWritingSpans("labels.css", source);
  assert.deepEqual(spans.map((span) => [span.text, span.line]), [["Continue—", 1], ["now", 2]]);
  assert.equal(spans.map((span) => span.text).join(""), "Continue—now");
  assert.deepEqual(findingsForSpans(spans, writingMatcher({ names: [], filler: [] }), new Set([1])),
    [{ line: 1, rule: "writing_em_dash" }]);
});

test("image resources and their type strings stay functional while content alternative text is judged", () => {
  const source = '.badge { content: image-set("asset—dark.png" 1x type("image/png")) / "Preview"; }';
  const spans = cssWritingSpans("labels.css", source);
  assert.deepEqual(spans, [{ kind: "label", text: "Preview", line: 1, decoded: true }]);
  assert.deepEqual(findingsForSpans(spans, writingMatcher({ names: [], filler: [] })), []);
  const alt = cssWritingSpans("labels.css", source.replace('"Preview"', '"Preview—detail"'));
  assert.deepEqual(findingsForSpans(alt, writingMatcher({ names: [], filler: [] })),
    [{ line: 1, rule: "writing_em_dash" }]);
  assert.deepEqual(cssWritingSpans("labels.css", '.badge { content: url("asset—dark.png") / "Preview"; }'),
    [{ kind: "label", text: "Preview", line: 1, decoded: true }]);
});


test("changing a property or its value introduces case forcing without duplicate same-line findings", () => {
  const before = '.badge { --caption-case:\n uppercase; }';
  const after = before.replace("--caption-case", "text-transform");
  const matcher = writingMatcher({ names: [], filler: [] });
  assert.deepEqual(findingsForSpans(cssWritingSpans("labels.css", before), matcher, new Set([1])), []);
  for (const line of [1, 2]) {
    assert.deepEqual(findingsForSpans(cssWritingSpans("labels.css", after), matcher, new Set([line])),
      [{ line, rule: "writing_forced_case" }]);
  }
  assert.deepEqual(findingsForSpans(cssWritingSpans("labels.css", '.badge { text-transform: uppercase; }'), matcher),
    [{ line: 1, rule: "writing_forced_case" }]);
});

test("adjacent content strings compose their visible phrase while slash alternative text stays separate", () => {
  const matcher = writingMatcher({ names: [], filler: [] });
  const source = '.badge { content: "Open " "project"; }';
  const spans = cssWritingSpans("labels.css", source);
  assert.equal(spans.map((span) => span.text).join(""), "Open project");
  assert.equal(spans[0]!.unit, spans[1]!.unit);
  assert.deepEqual(findingsForSpans(spans, matcher), []);
  assert.deepEqual(findingsForSpans(cssWritingSpans("labels.css", source.replace(';', ' / "lowercase";')), matcher),
    [{ line: 1, rule: "writing_sentence_case" }]);
});


test("CSS comment margins preserve wrapped sentences and real new sentences on changed lines", () => {
  const matcher = writingMatcher({ names: [], filler: ["In short"] });
  const cases = [
    { text: '/* The file contains\n * two images. */', expected: [] },
    { text: '/* The file closed.\n * review it. */', expected: [{ line: 2, rule: "writing_sentence_case" }] },
    { text: '/* In\n * short, use two images. */', expected: [{ line: 2, rule: "writing_formulaic_phrase" }] },
  ] as const;
  for (const sample of cases) {
    assert.deepEqual(findingsForSpans(cssWritingSpans("labels.css", sample.text), matcher, new Set([2])), sample.expected);
  }
});

test("real Svelte style comments retain the same wrapped-prose and changed-line behavior", () => {
  const matcher = writingMatcher({ names: [], filler: ["In short"] });
  const cases = [
    { text: '/* The file contains\n * two images. */', expected: [] },
    { text: '/* The file closed.\n * review it. */', expected: [{ line: 3, rule: "writing_sentence_case" }] },
    { text: '/* In\n * short, use two images. */', expected: [{ line: 3, rule: "writing_formulaic_phrase" }] },
  ] as const;
  for (const sample of cases) {
    const source = `<style>\n${sample.text}\n.badge { color: currentColor; }\n</style>`;
    assert.deepEqual(findingsForSpans(svelteWritingSpans("Example.svelte", source), matcher, new Set([3])), sample.expected);
  }
});

test("comment margins preserve remaining indentation and explicit Markdown list structure", () => {
  const body = '\n *     Keep these four spaces.\n * - Review this record.\n * - Keep this behavior.\n ';
  const normalized = '\n    Keep these four spaces.\n- Review this record.\n- Keep this behavior.\n ';
  const expected = extractMarkdownWriting(normalized);
  const actual = cssWritingSpans("labels.css", `/*${body}*/`);
  const projection = (spans: readonly { text: string; line: number; kind: string; opaque?: true; sentenceStart?: true }[]) =>
    spans.map(({ text, line, kind, opaque, sentenceStart }) => ({ text, line, kind, opaque, sentenceStart }));
  assert.deepEqual(projection(actual), projection(expected));
});


test("decoded HTML style-attribute newlines use the provided original-source line map", () => {
  const matcher = writingMatcher({ names: [], filler: ["In short"] });
  const cases = [
    { text: '/* The file contains\n * two images. */', expected: [] },
    { text: '/* The file closed.\n * review it. */', expected: [{ line: 1, rule: "writing_sentence_case" }] },
    { text: '/* In\n * short, use two images. */', expected: [{ line: 1, rule: "writing_formulaic_phrase" }] },
  ] as const;
  for (const sample of cases) {
    const spans = cssWritingSpans("Example.html", sample.text, { context: "declarationList", lineAt: () => 1 });
    assert.ok(spans.every((span) => span.line === 1));
    assert.deepEqual(findingsForSpans(spans, matcher, new Set([1])), sample.expected);
    const source = `<span style="${sample.text.replaceAll("\n", samples.html.encodedLineFeed)}"></span>`;
    const embedded = htmlWritingSpans("Example.html", source);
    assert.ok(embedded.every((span) => span.line === 1));
    assert.deepEqual(findingsForSpans(embedded, matcher, new Set([1])), sample.expected);
  }
});


test("An undecorated paragraph break preserves real star and dash list items", () => {
  const matcher = writingMatcher({ names: [], filler: [] });
  for (const marker of ["*", "-"]) {
    const body = ` Introduction.\n\n ${marker} lowercase source list item\n ${marker} following item\n `;
    const spans = cssWritingSpans("labels.css", `/*${body}*/`);
    const expected = [{ line: 3, rule: "writing_sentence_case" }, { line: 4, rule: "writing_sentence_case" }];
    assert.deepEqual(findingsForSpans(spans, matcher, new Set([3, 4])), expected);
    assert.deepEqual(findingsForSpans(spans, matcher, new Set([4])), [expected[1]]);
    const source = `<style>\n/*${body}*/\n</style>`;
    assert.deepEqual(findingsForSpans(svelteWritingSpans("Example.svelte", source), matcher, new Set([5])),
      [{ line: 5, rule: "writing_sentence_case" }]);
  }
});

test("Star-only starts retain the conventional block-comment margin interpretation", () => {
  const matcher = writingMatcher({ names: [], filler: [] });
  // Without an undecorated paragraph break, bare stars can also be a comment margin.
  for (const opening of ["/*", "/**"]) {
    const source = `${opening}\n * lowercase margin start\n * following words.\n */`;
    assert.deepEqual(findingsForSpans(cssWritingSpans("labels.css", source), matcher, new Set([2, 3])),
      [{ line: 2, rule: "writing_sentence_case" }]);
  }
});

test("An established margin preserves soft paragraphs, nested lists and code exclusions", () => {
  const body = [
    "",
    " * The file contains",
    " * two images.",
    " *",
    " *     lowercase code — example",
    " *",
    " * - lowercase outer item",
    " *   - lowercase child item",
    " *",
    " * ```css",
    ' * --example: "lowercase code — example";',
    " * ```",
    " ",
  ].join("\n");
  const normalized = [
    "",
    "The file contains",
    "two images.",
    "",
    "    lowercase code — example",
    "",
    "- lowercase outer item",
    "  - lowercase child item",
    "",
    "```css",
    '--example: "lowercase code — example";',
    "```",
    " ",
  ].join("\n");
  const projection = (spans: readonly { text: string; line: number; kind: string; opaque?: true; sentenceStart?: true }[]) =>
    spans.map(({ text, line, kind, opaque, sentenceStart }) => ({ text, line, kind, opaque, sentenceStart }));
  const spans = cssWritingSpans("labels.css", `/*${body}*/`);
  assert.deepEqual(projection(spans), projection(extractMarkdownWriting(normalized)));
  const matcher = writingMatcher({ names: [], filler: [] });
  const expected = [{ line: 7, rule: "writing_sentence_case" }, { line: 8, rule: "writing_sentence_case" }];
  assert.deepEqual(findingsForSpans(spans, matcher, new Set([3, 5, 7, 8, 11])), expected);
  assert.deepEqual(findingsForSpans(spans, matcher, new Set([8])), [expected[1]]);
});
