---
id: L-2026-11-29-reference-claims-survive-target-moves
date: 2026-11-29
source: stale provider-module citation after a source move
kind: guard
status: acted
acted_in: [engine/src/workflow/record-links.ts, engine/scripts/verification/source-view.ts, engine/scripts/verification/ratchet-baselines.ts, engine/scripts/verification/added-content.ts, engine/test/workflow/record-links.test.ts, engine/test/verification/added-content.test.ts]
---

## Observation

A target move can invalidate a source comment that the change never edits.
Checking only added comment lines misses the regression. Treating every
historical path-shaped word as a repository claim also misclassifies build
outputs, external examples and historical layouts.

## Lesson

Judge the consequence of a tree transition. A surviving citation that
resolved in the base tree retains that exact tracked target and its file or
directory kind. A new citation resolves in the candidate's namespace instead
of borrowing the base's homonym. An added occurrence is new work even when
the same broken spelling already appeared in the file.

## Change

The existing record-link owner extracts Markdown links, inline literal paths
and explicit `path::symbol` citations. The shared source lexer supplies only
comments; the existing Markdown parser keeps fenced examples literal. The
fixed-tree judge reuses the canonical Git readers and AST binding-pattern
owner. Controls cover target-only moves and deletions, symbols, directories,
package homonyms, nested new paths and near misses.

The existing staged-index and commit-range checks call this transition judge.
The staged check retains alternate-index context; the range check compares
the unique common base with the final endpoint. The existing Commit records
workflow supplies that range, so enforcement needs no additional workflow.

## Limits

Unqualified plain path prose, bare single-component literals, commands and
paths without repository namespace evidence are outside this narrow grammar.
Historical citations that never resolved in the base remain explicit audit
debt; they are not a newly accepted baseline. Module symbols cover direct
bindings and named exports. A transitive star export is not proof of a
missing symbol. The existing whole-tree Markdown-link contract remains
independent and unchanged.
