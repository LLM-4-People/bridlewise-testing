---
id: L-2026-11-30-unreadable-fixture-cleanup
date: 2026-11-30
source: Compile-cache permission fixture cleanup review
kind: tooling
status: acted
acted_in: [engine/test/prevention/compile-cache-pruning.test.ts]
---

## Observation

The compile-cache failure test makes an owned version directory unreadable.
Leaving that permission in place prevents the existing temporary-directory
owner from removing the fixture after the check.

## Lesson

Restore a fixture's captured permissions in finally before handing it back
to the ordinary cleanup owner. Assert that cleanup actually removed it;
registering cleanup alone does not prove removal.

## Change

The existing enabler test restores its own directory's original permission
and uses the shared withTempDir helper. It still requires the unreadable
cache to produce the original prune-failure diagnostic and now checks that
the fixture is absent when the helper returns. Historical scratch, shared
caches and production cache pruning are unchanged.
