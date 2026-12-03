import assert from "node:assert/strict";
import { test } from "node:test";
import { parse } from "svelte/compiler";

import { findingsForSpans, writingMatcher } from "../../../../shared/writing/policy.ts";

import { svelteWritingSpans } from "../../../scripts/verification/writing-svelte.ts";

test("Svelte authored labels and prose share markup flow without reading script data", () => {
  const source = [
    '<script>const internal = "MACHINE_DATA"; const user = { message: "EXTERNAL_DATA" };</script>',
    "<h2>Setup <strong>the</strong> app</h2>",
    '<p>Read <a href="/help">the instructions</a> before starting.</p>',
    '<button aria-label="Open project" title="Next action"><span>Open</span> project</button>',
    '<input type="submit" value="Save changes" /><input type="text" value="MACHINE_DATA" />',
    '<p lang="fr">Afficher le projet.</p>',
    "<Trans>Authored fallback</Trans>",
  ].join("\n");
  const spans = svelteWritingSpans("View.svelte", source);
  assert.deepEqual(spans.filter((span) => !span.opaque && /\p{L}/u.test(span.text)).map(({ line, text, kind }) => ({ line, text: text.trim(), kind })), [
    { line: 2, text: "Setup the app", kind: "label" },
    { line: 3, text: "Read the instructions before starting.", kind: "prose" },
    { line: 4, text: "Open project", kind: "label" },
    { line: 4, text: "Next action", kind: "label" },
    { line: 4, text: "Open project", kind: "label" },
    { line: 5, text: "Save changes", kind: "label" },
    { line: 6, text: "Afficher le projet.", kind: "prose" },
    { line: 7, text: "Authored fallback", kind: "prose" },
  ]);
  assert.ok(spans.every((span) => span.decoded === true));
});

test("Svelte entities decode once while physical source lines remain authoritative", () => {
  const spans = svelteWritingSpans("Entities.svelte", "<p>First&#10;second &amp;mdash;\nSecond &amp;amp;.</p>");
  assert.deepEqual(spans.map(({ line, text }) => ({ line, text })), [
    { line: 1, text: "First second &mdash;" },
    { line: 2, text: "\nSecond &amp;." },
  ]);
  assert.equal(spans[0]?.unit, spans[1]?.unit);
  assert.equal(spans[0]?.sentenceStart, true);
  assert.equal(spans[1]?.sentenceStart, undefined);
  const attributes = svelteWritingSpans("Labels.svelte", '<button aria-label="First&#10;second\nPhysical third">Open</button>');
  assert.deepEqual(attributes.map(({ line, text }) => ({ line, text })), [
    { line: 1, text: "First second" },
    { line: 2, text: "\nPhysical third" },
    { line: 2, text: "Open" },
  ]);
});

test("Svelte output expressions admit literal branches and quasis, never dynamic data or localization keys", () => {
  const source = [
    '<button>{ready ? "Open task" : "Close task"}</button>',
    '<p>{active && "Shown now"}</p>',
    '<p>{label || "Fallback label"}</p>',
    '<p>{t("TRANSLATION_KEY")}</p><p>{user.message}</p>',
    '<p>{`Hello ${user.name} there`}</p>',
    '<p>{"&mdash;"}</p>',
  ].join("\n");
  const spans = svelteWritingSpans("Expressions.svelte", source);
  assert.deepEqual(spans.filter((span) => !span.opaque).map((span) => span.text), ["Open task", "Close task", "Shown now", "Fallback label", "Hello ", " there", "&mdash;"]);
  const branches = spans.filter((span) => span.line === 1 && !span.opaque);
  assert.ok(branches.every((span) => span.sentenceStart === true));
  assert.notEqual(branches[0]?.unit, branches[1]?.unit);
  assert.equal(spans.find((span) => span.text === " there")?.sentenceStart, undefined);
});

test("Svelte multiline literals use actual compiler values and physical source ranges", () => {
  const template = svelteWritingSpans("Template.svelte", "<p>{`First\nSecond`}</p>").filter((span) => !span.opaque);
  assert.deepEqual(template.map(({ line, text }) => ({ line, text })), [{ line: 1, text: "First\n" }, { line: 2, text: "Second" }]);
  assert.equal(template[0]?.unit, template[1]?.unit);
  const escaped = svelteWritingSpans("Escaped.svelte", '<p>{"First\\nSecond"}</p>').filter((span) => !span.opaque);
  assert.deepEqual(escaped.map(({ line, text }) => ({ line, text })), [{ line: 1, text: "First\nSecond" }]);
  const continued = svelteWritingSpans("Continued.svelte", '<p>{"First\\\nSecond"}</p>').filter((span) => !span.opaque);
  assert.deepEqual(continued.map(({ line, text }) => ({ line, text })), [{ line: 1, text: "First" }, { line: 2, text: "Second" }]);
});

test("Svelte fragments, alternatives, loops and snippets retain their authored static content", () => {
  const source = [
    "{#if ready}<p>Ready.</p>{:else}<p>Waiting.</p>{/if}",
    "{#each items as item}<span>{item.label}</span><button>Inspect item</button>{:else}<p>No items.</p>{/each}",
    "{#snippet panel()}<h2>Panel title</h2>{/snippet}",
    "{@render panel()}",
  ].join("\n");
  assert.deepEqual(svelteWritingSpans("Branches.svelte", source).filter((span) => !span.opaque && /\p{L}/u.test(span.text)).map((span) => span.text), ["Ready.", "Waiting.", "Inspect item", "No items.", "Panel title"]);
});

test("dynamic Svelte slots remain grammatical words while conditional labels stay distinct", () => {
  const source = "<button>Open {project} details</button>";
  const spans = svelteWritingSpans("Dynamic.svelte", source);
  assert.deepEqual(findingsForSpans(spans, writingMatcher()), []);
  assert.equal(spans.map((span) => span.opaque ? "WORD" : span.text).join(""), "Open WORD details");
  assert.ok(spans.every((span) => span.unit === spans[0]?.unit));
  assert.ok(spans.every((span) => !span.text.includes("project")));
  assert.deepEqual(findingsForSpans(svelteWritingSpans("DynamicAttribute.svelte", '<button aria-label="Open {project} details">Open task</button>'), writingMatcher()), []);
  const wrongAttribute = svelteWritingSpans("WrongAttribute.svelte", '<button aria-label="Open {project} Details">Open task</button>');
  assert.ok(findingsForSpans(wrongAttribute, writingMatcher()).some((finding) => finding.rule === "writing_sentence_case"));
  const alternatives = svelteWritingSpans("Alternatives.svelte", '<button>Open {archived ? "archive" : "project"} details</button>');
  assert.deepEqual(findingsForSpans(alternatives, writingMatcher()), []);
  const labels = alternatives.filter((span) => span.text.trim() === "archive" || span.text.trim() === "project");
  assert.equal(labels.length, 2);
  assert.notEqual(labels[0]?.unit, labels[1]?.unit);
  assert.deepEqual(findingsForSpans(svelteWritingSpans("Literal.svelte", '<h2>Setup {"the"} app</h2>'), writingMatcher()), []);
  const wrong = svelteWritingSpans("Wrong.svelte", '<button>Open {archived ? "Archive" : "Project"} details</button>');
  assert.ok(findingsForSpans(wrong, writingMatcher()).some((finding) => finding.rule === "writing_sentence_case"));
});

test("Svelte code, quoted human data and textarea values remain outside authored UI prose", () => {
  const source = [
    "<pre>Preformatted data</pre><code>Code data</code><kbd>Keyboard data</kbd><samp>Sample data</samp>",
    "<blockquote>Recorded statement</blockquote><q>Quoted text</q><cite>Quoted source</cite><textarea>Human input</textarea>",
    "<CodeBlock>External source</CodeBlock>",
    "<p>Authored explanation.</p>",
  ].join("\n");
  const quoted = svelteWritingSpans("Quoted.svelte", source);
  assert.deepEqual(quoted.filter((span) => !span.opaque && /\p{L}/u.test(span.text)).map((span) => span.text.trim()), ["Authored explanation."]);
  assert.ok(quoted.some((span) => span.opaque));
  assert.ok(quoted.filter((span) => span.opaque).every((span) => span.text === ""));
  assert.deepEqual(svelteWritingSpans("Standalone.svelte", '<pre>Quoted data</pre><a href="/help">Open project</a>').filter((span) => !span.opaque).map(({ text, kind }) => ({ text, kind })), [
    { text: "Open project", kind: "label" },
  ]);
  assert.deepEqual(svelteWritingSpans("Anonymous.svelte", '<div>Read <a href="/help">the instructions</a> before starting.</div>').map(({ text, kind }) => ({ text, kind })), [
    { text: "Read the instructions before starting.", kind: "prose" },
  ]);
});

test("Svelte HTML comments reuse Markdown authorship while script comments stay with the code adapter", () => {
  const source = [
    "<script>// Code adapter owns this explanation.\nconst x = 1;</script>",
    "<!--",
    "Authored template explanation.",
    "",
    "> External quotation.",
    "-->",
    "<p>Visible text.</p>",
  ].join("\n");
  assert.deepEqual(svelteWritingSpans("Comments.svelte", source).map((span) => span.text), ["Authored template explanation.", "Visible text."]);
});

test("Svelte root CSS, static style attributes and style directives reuse the CSS owner", () => {
  const source = [
    '<p style="color: red;&#10;text-transform: uppercase">Visible text.</p>',
    '<button style:text-transform="uppercase">Open</button>',
    "<style>",
    "p { text-transform: uppercase; }",
    "</style>",
  ].join("\n");
  assert.deepEqual(svelteWritingSpans("Styles.svelte", source).filter((span) => span.kind === "case-style").map((span) => span.line), [1, 2, 4]);
});

test("Svelte wrapped heading spans retain one logical flow and separate paragraphs have distinct units", () => {
  const heading = svelteWritingSpans("Heading.svelte", "<h2>Getting\n<strong>Started</strong></h2>");
  assert.deepEqual(heading.map(({ line, text }) => ({ line, text })), [{ line: 1, text: "Getting" }, { line: 2, text: "\nStarted" }]);
  assert.equal(heading[0]?.unit, heading[1]?.unit);
  assert.equal(heading[0]?.sentenceStart, true);
  assert.equal(heading[1]?.sentenceStart, undefined);
  const paragraphs = svelteWritingSpans("Paragraphs.svelte", "<p>First.</p><p>Second.</p>");
  assert.notEqual(paragraphs[0]?.unit, paragraphs[1]?.unit);
});

test("Svelte inline literal words remain opaque parts of their heading unit", () => {
  const leading = svelteWritingSpans("Leading.svelte", "<h2><code>git</code> commands</h2>");
  assert.deepEqual(leading.map(({ text, opaque, kind, sentenceStart }) => ({ text, opaque, kind, sentenceStart })), [
    { text: "", opaque: true, kind: "label", sentenceStart: undefined },
    { text: " commands", opaque: undefined, kind: "label", sentenceStart: undefined },
  ]);
  assert.equal(leading[0]?.unit, leading[1]?.unit);
  const middle = svelteWritingSpans("Middle.svelte", "<h2>Run <samp>git status</samp> now</h2>");
  assert.equal(middle.map((span) => span.opaque ? "WORD" : span.text).join(""), "Run WORD now");
  assert.ok(middle.every((span) => span.unit === middle[0]?.unit));
});

test("Svelte soft wraps retain empty physical parts and concatenate verbatim", () => {
  const spans = svelteWritingSpans("WrappedFiller.svelte", "<p>It is important to\n\nnote the result.</p>");
  assert.equal(spans.map((span) => span.text).join(""), "It is important to\n\nnote the result.");
  assert.deepEqual(spans.map((span) => span.line), [1, 2, 3]);
  assert.ok(spans.every((span) => span.unit === spans[0]?.unit));
});

test("Svelte can reuse the admitting compiler AST and still verifies its source ranges", () => {
  const source = "<p>Authored text.</p>";
  const parsed = parse(source, { modern: true, filename: "Bound.svelte" });
  assert.deepEqual(svelteWritingSpans("Bound.svelte", source, parsed), svelteWritingSpans("Bound.svelte", source));
  const element = parsed.fragment.nodes[0];
  assert.equal(element?.type, "RegularElement");
  if (element?.type !== "RegularElement") throw new Error("Expected the actual parsed paragraph");
  const text = element.fragment.nodes[0];
  if (text?.type !== "Text") throw new Error("Expected actual parsed text");
  text.raw = "Foreign source";
  assert.throws(() => svelteWritingSpans("Bound.svelte", source, parsed), /Svelte writing source range is not representable/u);
});

test("malformed Svelte is an explicit source failure rather than an empty extraction", () => {
  assert.throws(() => svelteWritingSpans("Broken.svelte", '<button title="Unclosed>Text</button>'), (error: unknown) => error instanceof SyntaxError
    && /^Broken\.svelte:\d+: Svelte writing parse failed$/u.test(error.message));
});

test("Cockpit answer words use the imported grammar and rendered component", () => {
  const source = [
    '<script>import Reason from "../response/Answer.svelte"; import * as grammar from "../response/grammar.ts";',
    'import { refused as decline, present } from "../response/grammar.ts"; import { failed } from "./other.ts";</script>',
    '<Reason answer={decline(`reason — ${model.reason}`)} />',
    '<Reason answer={grammar.pending("loading files")} />',
    '<Reason answer={grammar.absent("nothing — " + external)} />',
    '<Reason answer={grammar.failed(external)} />',
    '<Reason answer={present("untrusted — payload")} />',
    '<Other answer={decline("unrelated — prop")} /><Reason answer={failed("unrelated — factory")} />',
    '<Reason answer={decline(reasonOf("machine — identifier"))} data-key="machine — identifier" />',
    '<Reason answer={grammar.failed(`${external} Read — again`)} />',
  ].join("\n");
  const rules = findingsForSpans(svelteWritingSpans("src/cockpit/editor/Example.svelte", source), writingMatcher());
  assert.deepEqual(rules.map(({ line, rule }) => [line, rule]), [
    [3, "writing_em_dash"], [3, "writing_sentence_case"], [4, "writing_sentence_case"],
    [5, "writing_em_dash"], [5, "writing_sentence_case"], [10, "writing_em_dash"],
  ]);
});

test("Cockpit answer imports respect template-local bindings and their boundaries", () => {
  const source = [
    '<script>import Answer from "../response/Answer.svelte"; import { refused } from "../response/grammar.ts";</script>',
    '{#each values as {factory: refused}}<Answer answer={refused("unrelated — local")} />',
    '{:else}<Answer answer={refused("Genuine — fallback")} />{/each}',
    '{#await work then Answer}<Answer answer={refused("unrelated — component")} />{/await}',
    '{#snippet example({refused})}<Answer answer={refused("unrelated — snippet")} />{/snippet}',
    '{#if ok}{@const refused = foreign}<Answer answer={refused("unrelated — local")} />{/if}',
    '<Host let:factory={refused}><Answer answer={refused("unrelated — slot")} /></Host>',
    '<Answer answer={refused("Genuine — sibling")} />',
    '<Host let:refused><Answer slot="named" answer={refused("Genuine — named slot")} /></Host>',
    '<Host><Answer slot="named" let:factory={refused} answer={refused("unrelated — slot binding")} /></Host>',
  ].join("\n");
  const rules = findingsForSpans(svelteWritingSpans("src/cockpit/render/Example.svelte", source), writingMatcher());
  assert.deepEqual(rules.map(({ line, rule }) => [line, rule]), [[3, "writing_em_dash"], [8, "writing_em_dash"], [9, "writing_em_dash"]]);
});
