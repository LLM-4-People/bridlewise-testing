---
id: L-2026-12-02-forge-label-prose-is-checked-before-outbound-writes
date: 2026-12-02
source: Forge label publication
kind: tooling
status: acted
acted_in: [engine/src/workflow/forge/plan.ts, engine/test/forge/plan.test.ts, engine/src/shared/writing-policy.ts, engine/src/shared/writing-config.ts, shared/writing/policy.ts]
---

## Observation

The Forge plan checked declarations and permissions before applying them, but it
could send newly authored label descriptions without consulting the repository's
shared writing policy.

## Lesson

Validate authored fields in the existing complete-plan preflight. Preserve names,
unchanged descriptions and unrelated literal fields, and refuse the batch before
its first write when a new description does not meet the shared policy.

## Change

The label planner uses the shared writing owner for new or changed descriptions.
It reports only rule and line diagnostics through the existing typed refusal.
The complete-plan guard prevents every write in a refused batch. This integration
covers label descriptions; other GitHub text has its own publication owner.

The format-neutral matcher and vocabulary live inside the engine's production
source boundary. The public Markdown adapter keeps its existing import path and
grammar. Both use the same configuration owner; no second policy or production
import exception is introduced.
