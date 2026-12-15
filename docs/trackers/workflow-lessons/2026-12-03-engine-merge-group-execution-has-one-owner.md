---
id: L-2026-12-03-engine-merge-group-execution-has-one-owner
date: 2026-12-03
source: Protected CI event-routing review
kind: tooling
status: acted
acted_in: [.github/workflows/ci.yml, tests/public/workflow-policy.test.mjs]
---

## Observation

The optional Engine suite ran on both merge groups and the subsequent main
pushes. The measured executions overlapped, so a completed-result lookup would
not have prevented the second execution. Matching commit IDs alone also do not
prove that event contexts or qualification contracts are interchangeable.

## Lesson

Give an optional expensive signal one explicit event owner when the required
composed-tree checks already remain in the merge queue. Preserve the real main
execution that existing health reporting and artifacts consume, rather than
adding a waiting job or treating an earlier result as a new execution.

## Change

Only the optional Engine job skips merge-group events. It still runs for
non-Draft pull requests, main pushes and explicit dispatches; Draft pull
requests still defer it before runner allocation. Every required job retains
its existing merge-group execution. The earlier optional composed-tree Engine
preview is intentionally removed; this does not change any past outcome,
required check, workload, summary artifact or main-health interpretation.
