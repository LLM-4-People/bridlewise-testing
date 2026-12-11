---
id: L-2026-12-03-config-bootstrap-before-parallel-fixtures
date: 2026-12-03
source: Public test listing and visual label shell fixture
kind: process
status: acted
acted_in: [tests/public/visual-plan.test.mjs]
---

## Observation

The public test listing reads the engine configuration while other public
files run. The visual label test created its shell-output directory through
the repository-local fixture owner, although the shell needed no repository
capability. On its first use, that owner created engine/.bridlewise and changed
the engine directory's link count and timestamps during the pinned read.

A controlled ordinary listing reproduced the same typed parent-identity
refusal. The first root observation equalled the fixture owner's before
observation, and the refused descriptor read equalled its after observation.
The corresponding control with an existing state directory completed. The
hosted failure did not record that directory-stat transition.

## Lesson

Use repository-local temporary state when the test needs that capability.
Keep a shell fixture that does not need it in the existing external temporary
directory owner. Assert physical placement through the shared path locator,
so restoring the old factory fails even after its state directory exists.
Keep configuration identity checks intact.

## Change

The visual label fixture uses the existing external temporary owner
and asserts that its physical location is outside the engine. Its fake GitHub
shell and assertions stay unchanged. The existing broader configuration-churn
tracker remains open; this repair does not claim to fix every engine-root
writer or to complete its statistical flake reproduction.

The control that restored the old factory failed the new placement assertion
with an existing state directory. The fixed full public suite completed with
201 passes, one existing skip and no failures, including the bare listing
commands and all visual-plan assertions. This is a local changed-source
qualification; hosted checks and the normal pull-request process still apply.
