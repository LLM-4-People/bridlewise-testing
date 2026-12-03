import samples from "./markup-samples.json" with { type: "json" };
import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_WRITING_POLICY, findingsForSpans, lintAuthoredText, writingJudge, writingMatcher, type WritingSpan } from "../../../../shared/writing/policy.ts";
import { writingFindings } from "../../../scripts/verification/writing-sources.ts";

const judge = writingJudge();

test("Labels retain configured product names, acronyms and calendar names", () => {
  for (const text of ["Configure macOS and GitHub Actions", "GitHub settings", "Release notes for December", "API", "Use the CLI", "Work of the GH-1 writer lane", "An App key reaches its rotation age"]) {
    assert.deepEqual(judge({line: 1, text, kind: "label"}), [], text);
  }
  for (const text of ["Getting Started", "Check-In", "SET-UP", "view settings"]) {
    assert.deepEqual(judge({line: 1, text, kind: "label"}), ["writing_sentence_case"], text);
  }
});

test("A sentence break in authored prose has a capital letter", () => {
  const prose = (text: string, sentenceStart?: true): WritingSpan => ({line: 1, text, kind: "prose", ...(sentenceStart ? {sentenceStart} : {})});
  for (const span of [prose("The build finished. review the results."), prose("THIS CHECK PROTECTS THE INDEX"), prose("review the results", true)]) {
    assert.deepEqual(judge(span), ["writing_sentence_case"]);
  }
  for (const span of [prose("under the current limits"), prose("Check the API, e.g. its status."), prose("Read: the configured API."), prose("API", true)]) {
    assert.deepEqual(judge(span), []);
  }
});

test("Inventory descriptions preserve literal examples and check authored prose", () => {
  function rules(text: string) {
    return lintAuthoredText(text, "markdown").map(finding => finding.rule);
  }
  assert.deepEqual(rules("- `agent-tools.test.ts` — the `agent-tools.test` module."), ["writing_em_dash", "writing_file_description"]);
  for (const subject of ["src/workflow/plan.ts", "src\\workflow\\plan.ts"]) {
    assert.deepEqual(judge({ line: 1, text: "the plan module.", kind: "file-description", subject }), ["writing_file_description"]);
  }
  assert.deepEqual(rules("- `guide.ts` outputs `—`."), []);
  assert.deepEqual(rules("- `guide.ts` records state — including reasons."), ["writing_em_dash"]);
  assert.deepEqual(rules("- `guide.ts` documents behavior. It's important to note that this exists."), ["writing_formulaic_phrase"]);
});

test("Escaped punctuation is decoded once according to its source format", () => {
  for (const text of ["Use — here.", samples.policy.named, samples.policy.decimal, samples.policy.hexadecimal]) {
    assert.deepEqual(judge({line: 1, kind: "prose", text}), ["writing_em_dash"]);
  }
  assert.deepEqual(judge({line: 1, kind: "prose", text: samples.policy.decodedText, decoded: true}), []);
});

test("Configured terms reach the same evaluator used for new publisher text", () => {
  assert.equal((lintAuthoredText("Try Lunar Studio", "label"))[0]?.rule, "writing_sentence_case");
  const policy = {...DEFAULT_WRITING_POLICY, names: [...DEFAULT_WRITING_POLICY.names, "Lunar Studio"]};
  assert.deepEqual(lintAuthoredText("Try Lunar Studio", "label", policy), []);
});

test("New lines are checked in the context of the complete Markdown blob", async () => {
  const source = ["# Existing Heading", "", "~~~", "This is a literal — value", "~~~", "", "## New Heading", ""];
  const bytes = Buffer.from(source.join("\n"));
  const file = {path: "guide.md", bytes, addedLines: [4, 7].map(line => ({line, text: source[line - 1]!}))};
  assert.deepEqual(await writingFindings([file]), [{path: "guide.md", line: 7, rule: "writing_sentence_case"}]);
});

test("Formatting and soft wraps keep the original finding location", () => {
  const match = writingMatcher();
  const spans: WritingSpan[] = [
    {unit: "paragraph", line: 4, kind: "prose", text: "An existing — dash. It is important"},
    {unit: "paragraph", line: 5, kind: "prose", text: " to note that building finished. check the result."},
    {unit: "heading", line: 7, kind: "label", text: "Getting "},
    {unit: "heading", line: 7, kind: "label", text: "Started"},
    {unit: "other-heading", line: 9, kind: "label", text: "Open "},
    {unit: "other-heading", line: 9, kind: "label", text: "the settings"},
  ];
  assert.deepEqual(findingsForSpans(spans, match, new Set([5, 7, 9])), [
    {line: 5, rule: "writing_formulaic_phrase"},
    {line: 5, rule: "writing_sentence_case"},
    {line: 7, rule: "writing_sentence_case"},
  ]);
});

test("Table headings use sentence case and data cells retain status values", () => {
  const source = ["| Decision State | Summary |", "| --- | --- |", "| standing | Check the result. review the file. |"].join("\n");
  assert.deepEqual(lintAuthoredText(source, "markdown"), [
    {line: 1, rule: "writing_sentence_case"},
    {line: 3, rule: "writing_sentence_case"},
  ]);
});
