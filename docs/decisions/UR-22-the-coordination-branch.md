---
id: UR-22
date: 2026-10-07
by: user
group: user-rules
status: in-force
implementation: standing
---
# The coordinator's record lives on the coordination branch

The coordinator's ONE current home is the separate private repository
declared with `kind: "notes"` in the [forge topology](../../engine/bridlewise.config.json),
on that repository's configured `protectedBranch`. Its [branch-root README][notes:]
directs the coordinator to the current plan. Reuse this declared home before
creating a location for a plan, brief, spec, report, handoff or round's notes;
keep it current as work changes, committed and pushed through that
repository's normal workflow.

The original instruction saved the scratchpad "IN THIS REPOSITORY" on a
local `coordination` branch, committed and pushed after every change and
never merged into `testing` or `master` (user, 2026-10-07). That former local
branch is history, rather than the current home. Private coordination records
stay in the declared private repository; public product decisions, tasks and
verification records stay in their existing public owners. The coordination
home references those owners instead of copying their semantic state
([UR-16](UR-16-one-thing-for-everything.md)).

Nothing durable lives only in temporary storage: a reboot wiped `/tmp` and
the scratchpad with it. The existing storage and safety-floor rules still
bind: nothing is created under `~/.local/state/bridlewise-*`, the keep-out
floor's wildcard (a link placed there on 2026-10-07 disabled every confined
command), and temporary roots follow
[D-19](D-19-temp-root-outside-the-safety-floor.md). Raw evidence follows
[EVD-STORE](EVD-STORE-raw-evidence-in-a-content-addressed-store.md).

- The recovery cutover block in `docs/trackers/TASKS.md` and the former local
  coordination branch are historical records. The declared private home is
  the current coordination owner
  ([REC-DIR](REC-DIR-useful-recovery-records-live-in-the-repository.md)).
- A record another existing owner already holds is cited there, rather than
  copied into the public product repository. Credentials and private content
  remain subject to [D-09](D-09-credentials-never-in-repository-records.md) and
  the [public boundary](../../AGENTS.md#public-boundary-and-publishing).

<!-- BEGIN GENERATED: repository links, from the repository identity (harness sync; engine/src/workflow/forge/repository-identity.ts) -->
[notes:]: https://github.com/LLM-4-People/bridlewise-coordination/tree/coordination
<!-- END GENERATED: repository links -->
