---
id: L-2026-11-30-decision-families-share-one-validated-observation
date: 2026-11-30
source: first-failure controls and independent review of authored architecture decision families
kind: tooling
status: acted
acted_in: [engine/src/workflow/architecture-module-entries.ts, engine/src/workflow/module-registrar.ts, engine/scripts/tooling/s1-verification.ts]
---

## Observation

An initial registrar read window could overwrite a newly authored decision. The corrected reader then exposed a separate ordering error: its census preceded a source added during family read-back. S1 also caught an invalid family and reparsed it through its production graph oracle, escaping the structured refusal. A valid literal family with no classification defaults required the same refusal boundary.

## Lesson

Bind bytes and identities at the actual read. Reuse one validated family, census, manifest and captured bytes across its consumers; refused input must not grant fallback classification or reach another family parser. Read back known family files before taking the fresh census. Preserve the canonical named-file byte contract when changing decision placement or indexing owners.

## Change

The implementation validates complete family plans before writing, reuses the existing journal for multiple files, and checks exact membership and texts afterward. S1 shares its cached manifest and handles only the declared invalid and unclassified input refusals. Regression controls cover read windows, population changes, private candidate refusals, recovery and bundled namespaces. Nine old/new vectors preserve reader results and output bytes; the reviewed source passes the 29-case component and configured production and strict-test types. The source implementation and bounded proof are complete. Normal publication, subsequent lifecycle checks and production domain activation remain separate.
