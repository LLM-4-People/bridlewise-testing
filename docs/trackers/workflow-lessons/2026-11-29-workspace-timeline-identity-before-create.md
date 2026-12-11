---
id: L-2026-11-29-workspace-timeline-identity-before-create
date: 2026-11-29
source: real workspace create and publication failures after successful persistent effects
kind: tooling
status: acted
acted_in: [engine/src/timeline/timeline-store.ts, engine/src/workflow/timeline-shard.ts, engine/src/workflow/workspace-manager.ts, engine/test/workspaces/timeline-shard.test.ts, engine/test/workspaces/workspace-integration.test.ts]
---

## Observation

A workspace create completed setup and persisted its active record, then failed when the timeline rejected the assembled ledger identity. The active workspace remained usable although the command reported failure. A later publication on another affected workspace also saved a real pull request before the same timeline rejection.

## Lesson

Validate the exact identities required by lifecycle evidence before workspace creation reserves a record, snapshots an overlay, creates a worktree, or starts setup. Use the timeline store's existing validator for both the derived shard ledger and raw correlation identities.

## Change

The bounded create preflight retains sensitive-identity rejection, the timeline-disabled behavior, existing shard ledger IDs, raw task correlation, and import/read semantics. It refuses affected names before creating a new workspace; it does not make those names usable, repair existing active records, change publication semantics, or authorize retrying completed effects. A source-compatible identity remedy and truthful reconciliation of already completed effects remain open.

The three create-mode causal controls demonstrate that removing this preflight
persists an active record and starts the declared setup command. The fixed
affected workspace tests pass. Existing legacy shard reopening and raw task
import remain covered; the sensitive-identity detector is unchanged.
