---
id: GH-PROJECTION
date: 2026-10-21
by: user
group: github
status: in-force
implementation: partial
route: P5.2
acted_in: [scripts/floor/roadmap-status.ts, tests/prevention/roadmap-status-owner.test.ts, .github/workflows/pages.yml]
---
# GitHub always reflects the harness

Anything posted by hand on GitHub goes stale the moment the project moves on.
If instead every page, issue and status on GitHub is computed from the
repository's own records, it is always current and can never disagree with
them.

The user's emphasis on the GitHub decisions, 2026-10-21: "ensure things are
really dynamics and deterministic as much as possible, like the github should
always automatically reflects the harness, its state, its issues, its tests,
etc".

- GitHub is a deterministic, always-current projection of the harness: its
  state, tracker, tests, budgets and decisions.
- Nothing is posted by hand, and no drift is possible: a projection can be
  rebuilt from the records at any time.

The implementation note of 2026-10-21 recorded the Pages build and the
tracker-backed roadmap. The GitHub projector was still planned, and a
separate workflow opened failure issues.

The [projector reference](../../engine/src/workflow/forge/projector/README.md)
identifies the GitHub fields it manages and the evidence behind each receipt.
The [floor status page](../floor/status.md) explains how to read the public
snapshot and its limits.
