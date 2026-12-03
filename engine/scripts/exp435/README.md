# EXP435 — context-trim comparison

EXP435 compared evicting earlier context (C16) with keeping a hierarchical
summary of earlier turns (C09). The model-backed worker has been retired.
The remaining `compare.mjs` script depends on that worker and cannot run in
this checkout.

Bridlewise uses the [conversation summary implementation](../../src/memory/unified/conversation-summary.ts)
to retain turn topics within a token budget. To check which turns the summary
retains, run this [unified memory test](../../test/memory/unified/unified.test.ts)
from the `engine/` directory. It uses two turns and needs no model.

```sh
node scripts/tooling/test-guards.ts '--test-name-pattern=^unified/conversation-summary: isTurnInSummary$' test/memory/unified/unified.test.ts
```
