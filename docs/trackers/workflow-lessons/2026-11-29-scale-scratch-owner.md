---
id: L-2026-11-29-scale-scratch-owner
date: 2026-11-29
source: Scale fixture review during the repository rename
kind: guard
status: acted
acted_in: [tests/performance/scale/prepare-fixture.ts, tests/performance/scale/stack.ts, tests/performance/scale/scratch-root-refusal.test.ts]
---

## Observation

The scale suite pointed at an example user's retired workspace tree. Its regression test required the old directory naming convention, and an explicitly supplied fixture destination skipped the default check.

## Lesson

A scratch directory holds real fixture databases, keys and a process ledger. Its location and permissions need to be verified where these callers first use it.

## Change

The scale suite uses the configured user cache and the shared private-directory and safety-floor checks. Its tests exercise a fresh cache, an operator override and an unsafe destination through both fixture constructors.
