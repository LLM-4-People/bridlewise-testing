---
id: L-2026-11-29-generated-block-exemptions-follow-path-ownership
date: 2026-11-29
source: Issue 221 generated-conflict data-loss boundary recovery
kind: guard
status: acted
acted_in: [engine/src/workflow/hash-binding-registry.ts, engine/test/verification/hash-binding-registry.test.ts]
---

## Observation

The generated-content classifier removed every registered generator's marker
body from every participating file. An authored example using another
file's markers could therefore look like regeneration and qualify for
whole-file conflict resolution that discards the authored edit.

## Lesson

Apply a generated-content exemption only to the path its existing registry
entry owns. Marker spelling alone does not grant ownership of authored text.

## Change

The shared classifier filters registered blocks by their owning path before
blanking their bodies. The regression iterates real registry entries, keeps
own-block regeneration eligible, and requires foreign example edits to remain
authored. Its dynamic non-vacuity guard requires a real cross-owner comparison.
