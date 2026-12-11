import assert from "node:assert/strict";
import { test } from "node:test";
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
