import assert from "node:assert/strict";
import { test } from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { changedFiles } from "../../../scripts/verification/added-content.ts";
import { writingFindings } from "../../../scripts/verification/writing-sources.ts";
import { configuredGitRepository } from "../../../src/git/worktree-port.ts";
import { gitOutput } from "../../../src/git/tree-reader.ts";
import { createRepoWithCommit, IDENTITY, makeGitContext, withGitAdapter } from "../../support/git-fixtures.ts";
import { isOtherWritingPath, otherWritingSpans } from "../../../scripts/verification/writing-other.ts";
import { findingsForSpans, writingMatcher } from "../../../../shared/writing/policy.ts";

async function dashLines(path: string, lines: string[], added?: number[]) {
  const spans = await otherWritingSpans(path, lines.join("\n") + "\n");
  return findingsForSpans(spans, writingMatcher(), added && new Set(added))
    .filter(finding => finding.rule === "writing_em_dash").map(finding => finding.line);
}

test("Python checks docstrings and literal CLI help at their physical lines", async () => {
  const lines = [
    "#!/usr/bin/env python3", '"""A module — explanation."""',
    'sample = "A recorded — value."', "def check():", '    """Read the file.',
    "", "    Report — the mismatch.", "", "    >>> print('Example — output')",
    "    Example — output", "", '    """', '    raise ValueError(f"Cannot read — {mapping[\\x27user — value\\x27]}")',
    'parser.add_argument("--path—name", help="Select — a path.", default="An arbitrary — value")',
    'argparse.ArgumentParser(description="An example \\u2014 description.")', 'print("Recorded — output.")',
  ];
  lines[12] = lines[12]!.replaceAll("\\x27", "'");
  assert.deepEqual(await dashLines("source.py", lines), [2, 7, 13, 14, 15]);
  assert.deepEqual(await dashLines("source.py", lines, [3, 7, 16]), [7]);
});

test("Bash preserves heredocs, expansions, stdout, redirects and caller arguments", async () => {
  const lines = ["#!/bin/sh", "# Report — the reason.", "cat <<'END'", "# Recorded — input.", "END",
    "example='Fictional — data'", "echo 'Recorded — output'", "echo 'Wrong — destination' > report",
    "printf 'Could not read — %s' 'Supplied — path' >&2", 'echo "Read \${name:-external — data}" 1>&2'];
  assert.deepEqual(await dashLines(".githooks/pre-commit", lines), [2, 9]);
});

test("C and C++ select comment prose and explicit stderr messages", async () => {
  const lines = ["/* A block.", " * A useful — explanation.", " */", "void report(void) {",
    '  const char *sample = "Untrusted — file";', '  fprintf(stderr, "Cannot read \\u2014 %s", "External — name");',
    '  fputs("Try — again.", stderr);', '  fprintf(stdout, "Data — %s", sample);', "}",
    "// A quoted example: \"user — words\".", "// See \x60sample—file\x60.", "// \x60\x60\x60",
    "// Code — inside a fence.", "// \x60\x60\x60", "// More — prose."];
  for (const path of ["source.c", "source.cpp", "source.h"]) {
    assert.deepEqual(await dashLines(path, lines), [2, 6, 7, 15]);
  }
});

test("grammar recovery is visible and excludes source bytes from syntax diagnostics", async () => {
  await assert.rejects(otherWritingSpans("source.py", "def private_value(:\n"), {
    name: "SyntaxError", message: "Writing source could not be parsed",
  });
  assert.equal(isOtherWritingPath(".githooks/mystery"), false);
  assert.equal(isOtherWritingPath("example.liquid"), false);
  assert.deepEqual(await otherWritingSpans("NOTICE", "External — words"), []);
});

test("Runtime substitutions and external quotations separate the surrounding authored words", async () => {
  const source = [
    'raise ValueError(f"It is {field} important to note that it failed.")',
    '# It is “reported text” important to note that this happened.',
    'raise ValueError("It is important to note that the run failed.")',
    '# Show “one — two” in the dialog.',
    '# The provider replied “one — two”.',
  ].join("\n");
  assert.deepEqual(findingsForSpans(await otherWritingSpans("task.py", source), writingMatcher()), [
    {line: 3, rule: "writing_formulaic_phrase"},
    {line: 4, rule: "writing_em_dash"},
  ]);
});


test("Gitignore checks only first-column comments in exact ignore filenames", async () => {
  for (const path of [".gitignore", "engine/.gitignore"]) assert.equal(isOtherWritingPath(path), true);
  for (const path of ["rules.gitignore", ".gitignore.tmpl", "Dockerfile", "Makefile", ".git/info/exclude"]) {
    assert.equal(isOtherWritingPath(path), false);
  }
  const source = ["# Keep — output.", "\\#literal — pattern", " # Space — pattern", "\t# Tab — pattern",
    "/output#inline — pattern", "!negated — pattern", "# Read — this.\r"];
  assert.deepEqual(await dashLines(".gitignore", source), [1, 7]);
  assert.deepEqual(await dashLines("engine/.gitignore", source, [2, 3, 4, 5, 6, 7]), [7]);
});

test("Gitignore comments reuse Markdown literals and original physical lines", async () => {
  const source = ["# A genuine — explanation.", "# Use `path—name` and [the guide](./path—name.md).",
    "# > The provider said — this.", "# ```ignore", "# # Recorded — specimen", "# ```",
    "#     Code — specimen", "#", "# A final — explanation.", "# The provider replied “one — two”."];
  assert.deepEqual(await dashLines(".gitignore", source), [1, 9]);
  assert.deepEqual(await dashLines(".gitignore", source, [5, 7, 9]), [9]);
});

test("Gitignore preserves blank paragraphs, soft wraps and pattern boundaries", async () => {
  const source = ["# The file contains", "# two items.", "", "# The file closed.", "# review it.",
    "/output/", "# lower after a pattern.", "", "# It is important to", "# note that the run failed."];
  const spans = await otherWritingSpans(".gitignore", source.join("\n"));
  assert.deepEqual(findingsForSpans(spans, writingMatcher(), new Set([2])), []);
  assert.deepEqual(findingsForSpans(spans, writingMatcher(), new Set([5, 7, 10])), [
    {line: 5, rule: "writing_sentence_case"}, {line: 7, rule: "writing_sentence_case"},
    {line: 10, rule: "writing_formulaic_phrase"},
  ]);
  // A noncomment that resembles a fence cannot open a literal block over later comments.
  assert.deepEqual(await dashLines(".gitignore", ["```", "# Actual — guidance."]), [2]);
});

test("Gitignore recognizes a byte order mark only before the first physical line", async () => {
  assert.deepEqual(await dashLines(".gitignore", ["\uFEFF# Actual — guidance."]), [1]);
  assert.deepEqual(await dashLines(".gitignore", ["/output/", "\uFEFF# Literal — pattern", "# Actual — guidance."]), [3]);
});

test("Gitignore staged and range checks use Git blobs and added comment lines", async () => {
  const cases = withGitAdapter((git, _runtime, root) => {
    const repositoryPath = createRepoWithCommit(git, root, "ignore-writing");
    const file = join(repositoryPath, ".gitignore");
    writeFileSync(file, "# An inherited — debt.\n/output/\n");
    const commit = (message: string, stageAll: boolean) => git.commit(
      {path: repositoryPath, message, identity: IDENTITY, allowEmpty: false, stageAll}, makeGitContext(repositoryPath, "commit"));
    commit("Declare ignore patterns", true);
    const repository = configuredGitRepository({}, repositoryPath);
    const run = (...args: string[]) => gitOutput(repository, args).stdout.toString().trim();
    const base = run("rev-parse", "HEAD");
    writeFileSync(file, "# An inherited — debt.\n# New — guidance.\n/output — pattern/\n");
    run("add", "--", ".gitignore");
    // The clean working copy must not hide the bad staged comment.
    writeFileSync(file, "# An inherited — debt.\n# Correct guidance.\n/output — pattern/\n");
    const staged = changedFiles(repositoryPath, [base], {kind: "index"});
    commit("Record the staged comment", false);
    const head = run("rev-parse", "HEAD");
    const range = changedFiles(repositoryPath, [base], {kind: "commit", commit: head});
    writeFileSync(file, "# An inherited — debt.\n/output — pattern/\n");
    run("add", "--", ".gitignore");
    const patternOnly = changedFiles(repositoryPath, [base], {kind: "index"});
    return {staged, range, patternOnly};
  });
  const expected = [{path: ".gitignore", line: 2, rule: "writing_em_dash"}];
  assert.deepEqual(await writingFindings(cases.staged), expected);
  assert.deepEqual(await writingFindings(cases.range), expected);
  assert.deepEqual(await writingFindings(cases.patternOnly), []);
});


test("Gitignore blank interpretation cannot carry fences across literal patterns", async () => {
  for (const pattern of ["real", "\t", "\u00a0", "\u2003", "\uFEFF", "\u000b", " \t", "x\t", "x\u00a0"]) {
    assert.deepEqual(await dashLines(".gitignore", ["# ```text", pattern, "# Read the report — then close it."]), [3], JSON.stringify(pattern));
  }
  for (const blank of ["", " ", "  ", "\r"]) {
    assert.deepEqual(await dashLines(".gitignore", ["# ```text", blank, "# Recorded — specimen.", "# ```"]), [], JSON.stringify(blank));
  }
});
