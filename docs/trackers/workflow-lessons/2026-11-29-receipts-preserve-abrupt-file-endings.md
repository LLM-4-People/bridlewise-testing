---
id: L-2026-11-29-receipts-preserve-abrupt-file-endings
date: 2026-11-29
source: PR955 receipt refusal after test execution and run-scope memory kills
kind: guard
status: acted
acted_in: [engine/scripts/tooling/inventory-test-run.ts, engine/scripts/tooling/test-receipt.ts, engine/test/workflow/inventory-test-run.test.ts]
---

## Observation

The authenticated PR955 engine run reported CPU work, then refused test receipt
accounting after execution. The admitted run also reported two scope memory
kills at release. Its original file events and counts were not retained, so the
killed process and the failed receipt predicate remain unknown. Printed message
order does not establish when the kills occurred.

The accountant has a narrower source gap: an emitted abnormal file-process exit
after child tests started is ignored unless it is a watchdog abort. Its pending
enqueued tests can then leave the strict receipt identity unbalanced. This is a
concrete source path to qualify, not proof of that run's underlying cause.

## Lesson

Preserve an observed abnormal file ending and its unfinished test identities as
a failed result. Never infer a signal, memory cause or passing result from an
absent terminal. Keep ordinary assertion failures from gaining duplicate file
rows, and keep unknown or undispatched work visible.

## Change

The existing accountant now retains an emitted abnormal file-process ending
after tests started as one failed file terminal. It cancels only that file's
unfinished enqueued tests, using the existing exact file-terminal reconciliation.
The receipt schema, expected inventory and strict count identity are unchanged.

The real-process control first reproduced the dropped native SIGKILL wrapper
and the receipt refusal. With the correction, all twenty-eight cases in the
existing accountant test file passed once, including ordinary-failure de-dup,
load crashes, watchdog endings and the new failed-receipt roundtrip. The first
negative and original hosted failures remain preserved.

The correction covers emitted file wrappers; it does not invent an upstream
wrapper that Node suppresses, identify the hosted memory kill, or claim a full
engine result. The ordinary staged compile and generated-facts gates remain the
commit authority. No memory stress, retry, cap change or alternate runner is
part of this milestone.
