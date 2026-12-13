---
id: L-2026-11-29-target-baseline-acquisition-sharing
date: 2026-11-29
source: Overlapping native target-baseline measurements
kind: guard
status: pending
route: M1-X5
---

## Observation

Separate normal workspace validations measured the same target tree while
their suites overlapped. Their different failure counts, cache conditions
and unjudged budgets did not prove equivalent executions. The baseline
acquisition memo belonged to one manager process, while the repository
already had shared lock and immutable receipt owners.

## Lesson

Share an explicitly compatible registered attempt at the acquisition owner.
Retain its native failure, missing evidence and budget status. A common tree
or hash cannot replace execution identity, current qualification or proof
that an outer command finished with no owned children.

## Change

Reuse the existing gate key representation, repository registry, native file
lock and immutable receipt publication. Keep the producer's exact invocation
and ledger admission at the workspace manager, and qualify cancellation and
owner loss before enabling acquisition sharing. Measure actual work saved
separately from a deterministic execution-count comparison.

## Bounded implementation milestone

The manager now consumes an optional acquisition capability. A controlled native fixture first records two target executions and two passing candidate qualifications. With compatible supplied facts, one target execution serves both requests while both candidates still execute independently. Missing or mismatched facts keep the independent route; failed, unjudged, incomplete or missing target evidence cannot qualify the observer.

The fixture uses explicit controlled identities and synthetic numeric ledger readings. It proves the sharing and refusal contracts, not an Engine/Web speedup or production provenance. The ordinary configured runner still supplies no acquisition capability. Actual executable, installed-dependency and environment evidence at the existing execution owners remains unfinished; this lesson stays pending.
