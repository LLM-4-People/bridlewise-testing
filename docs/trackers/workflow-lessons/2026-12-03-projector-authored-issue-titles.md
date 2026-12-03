---
id: L-2026-12-03-projector-authored-issue-titles
date: 2026-12-03
source: Main health issue titles
kind: process
status: acted
acted_in: [engine/src/workflow/forge/projector/project.ts, engine/test/forge/main-red.test.ts]
---

## Observation

The main-health projector authored issue titles that started with a lowercase
branch identifier. Its existing tests asserted those titles without checking
the shared writing policy. Failure paths, messages and owner names are external
records whose original case and punctuation must stay precise.

## Lesson

Check first-party wording where the existing formatter produces its actual
output. A neutral fixture keeps imported records outside the writing check.
Use the canonical matcher in the existing test rather than adding a runtime
dependency to the confined projector or normalizing external text.

## Change

The two issue titles start with a sentence while preserving the branch name.
The existing red-and-green test checks both generated titles through the shared
engine policy. The hostile reporter case checks the complete escaped row,
including its original case and punctuation. Original lowercase, uppercase red
and em dash green template controls each fail the intended policy assertion;
the fixed four-case file passes. Issue keys and lifecycle behavior stay covered
by those existing cases. The title change legitimately changes the projection's
computed digest through its existing owner.
