---
id: L-2026-11-30-schema-convergence-check-scope
date: 2026-11-30
source: Review of the schema convergence test's per-test CPU use
kind: tooling
status: acted
acted_in: [engine/test/workflow/harness-commands.test.ts]
---

## Observation

The schema convergence test called the full architecture and test-inventory
checks twice on its repository copy. Neither result was part of the schema
contract it exercised. The development and feature branches also differed in
how often their architecture checks scanned the module registrar.

## Lesson

Before changing a budget or shrinking a fixture, trace which check actually
verifies each assertion. Keep the operations that produce the artifact and
the independent checks that accept and refuse it. Report timing against the
revision that was measured.

## Change

The fixture still edits the contract, runs both write-enabled regenerations
and compares the resulting artifact and policy digests. It checks the current
schema, restores the stale schema and checks that validation fails. Both
fixture calls use the existing options to skip the architecture and inventory
checks. The registrar still runs, and ordinary harness validation retains its
default checks.
