---
id: L-2026-11-29-slot-runs-bound-caller-wall-ceilings
date: 2026-11-29
source: Slot command execution-bound review
kind: tooling
status: acted
acted_in: [engine/src/workflow/slot-cli.ts, engine/test/process/instrument-lock.test.ts]
---

## Observation

Every slot command used the engine watchdog's wall ceiling. A caller could
not declare a shorter ceiling for an individual job through the existing door.

## Lesson

Resolve a caller's execution bound at the shared admission owner, bounded by
the operator's existing maximum. Refuse invalid input before admission, pass
the resolved value to the native supervisor, and report the value used.

## Change

The slot API and CLI accept a shorter wall ceiling while retaining the
declared watchdog as their default and maximum. Controls exercise native
termination, finite commands that expose an ignored ceiling, unchanged
default and child-argument behavior, and zero-effect input refusals.
