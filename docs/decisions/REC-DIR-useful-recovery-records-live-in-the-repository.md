---
id: REC-DIR
date: 2026-10-04
by: user
group: user-rules
status: in-force
implementation: done
acted_in: [docs/trackers/TASKS.md]
---
# Useful work lives in the repository

"remember to keep things in this repo, anything that is useful shouldn't sit
in your temp" (user, 2026-10-04). Useful plans, findings, verification
reports, evidence and continuation notes are versioned in their existing
owners. Public product records use `docs/design/`, `docs/findings/`,
`docs/trackers/` and `docs/decisions/`. Private coordinator plans, goals,
progress and handoffs use the ONE private coordination home declared by
[UR-22](UR-22-the-coordination-branch.md), selected from the existing
[forge topology](../../engine/bridlewise.config.json). Start at its
[branch-root entry][notes:]. That home references public task and evidence
owners instead of duplicating their semantic state.

Private scratch is staging only: it is never the sole home of a useful
record. A useful record held only outside its versioned owner is not
retained. A user instruction given in conversation is such a record. An
instruction governing the public product lands in this directory as a
decision, or as a bounded edit to the decision that already states it.
Private coordination instructions and context stay in the declared private
home. Neither lives only in a brief, a tracker line or a chat log, and other
documents cite the decision's id instead of restating it.

The interrupted recovery executed this rule through
RECOVERY-DURABLE-RECORDS: the sealed retention plan and its bound selection
were imported byte-exact as routing inputs, and its small records (plans,
specs, reviews) were versioned under `docs/findings/recovery/` and
`docs/design/recovery/`. The completed cutover's original public owner was
`docs/trackers/TASKS.md`. Its historical plan, retention report and manifest
are private records; their present public locators are the
[design boundary](../design/recovery/README.md) and
[evidence boundary](../findings/recovery/evidence/README.md).
[EVD-STORE](EVD-STORE-raw-evidence-in-a-content-addressed-store.md) records
the retained archive. These locators preserve history without publishing the
private corpus. As AMENDED on 2026-10-07:

- **Raw evidence is kept by content outside git**
  ([EVD-STORE](EVD-STORE-raw-evidence-in-a-content-addressed-store.md)): the
  recovery's raw evidence folder `docs/findings/recovery/evidence/` is held in
  the evidence store, and the repository commits its generated manifest, so
  every cited path stays verifiable byte for byte. "Exact bytes" is the
  manifest's sha256, not a committed copy.
- **A record another existing owner holds is referenced, not
  copied** ([UR-16](UR-16-one-thing-for-everything.md)).
- **The current coordination owner is the declared private notes repository
  and its protected branch** ([UR-22](UR-22-the-coordination-branch.md)).
  The 2026-10-04 cutover moved
  the consolidated coordinator state into `docs/trackers/TASKS.md` (after an
  independent CLEAR-TO-ACTIVATE check). That block and its subsequent local
  coordination branch are now history; they do not select the current home.
  Both immutable coordinator records are in the evidence store under
  `docs/findings/recovery/evidence/coordinator/`.

Bounds this rule carries from its neighbors: credentials never become
records ([D-09](D-09-credentials-never-in-repository-records.md)); disposable
runtime temp roots stay outside the safety floor
([D-19](D-19-temp-root-outside-the-safety-floor.md)); one owner per semantic
fact, with this directory the one home of public product rules and decisions
([UR-01](UR-01-dry-kiss-yagni-one-owner.md)); retained tooling lands with
its committed artifact
([D-20](D-20-generating-tooling-lands-with-its-artifact.md)). Importing a
record grants no workload, spend or admission; historical evidence is never
a supported runtime owner.

<!-- BEGIN GENERATED: repository links, from the repository identity (harness sync; engine/src/workflow/forge/repository-identity.ts) -->
[notes:]: https://github.com/LLM-4-People/bridlewise-coordination/tree/coordination
<!-- END GENERATED: repository links -->
