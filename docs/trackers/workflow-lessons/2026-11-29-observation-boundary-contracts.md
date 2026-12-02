---
id: L-2026-11-29-observation-boundary-contracts
date: 2026-11-29
source: Read-only observation journal and unit-renderer qualification
kind: guard
status: acted
acted_in: [engine/src/workflow/forge/observation-state.ts, engine/src/workflow/forge/observation-units.ts, engine/test/forge/observation.test.ts]
---

## Observation

The first whole-file run retained 14 failures. Thirteen reached the real
immutable receipt owner and exposed missing JSON-line framing. The remaining
failure exposed JavaScript replacement-string semantics in systemd dollar
escaping. Private fixtures alone would not have established the production
writer/reader contract.

## Lesson

Keep serialization and native grammar contracts at their existing boundary.
Exercise the real production adapter before corrupting its output, preserve
strict framing and integrity validation, and use literal replacements when a
replacement API gives dollar signs a special meaning.

## Change

The observation journal shares one exact canonical JSON-line framing helper
between writes and reads; the immutable receipt owner remains strict. Real
adapter controls reopen the journal, verify persisted bytes and hashes, and
retain intended corruption and partial-failure judgments. The pure unit
renderer doubles dollars through a literal-returning callback. The same
41-test whole file passes after these cause changes. No service installation
or live GitHub completeness is implied.
