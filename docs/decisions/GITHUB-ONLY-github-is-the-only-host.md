---
id: GITHUB-ONLY
date: 2026-10-21
by: user
group: github
status: in-force
implementation: partial
route: P2.1
acted_in: [.github/workflows/ci.yml, .github/workflows/test-shards.yml, .github/workflows/pages.yml, tests/public/workflow-policy.test.mjs]
---
# GitHub is the only host

Work spread over two code hosts is work nobody can see in one place, with two
sets of permissions to secure and two copies that can disagree. So everything
moves to one host, GitHub, and the rules that protect it are enforced by
GitHub itself rather than by local scripts alone.

The user, 2026-10-21: "github should be the only repo, set it up as best as
possible, i need the ci, automation, the repos, the docs, all of it to be very
novel, smart, dynamic, one source of truth, implemented at the lowest choking
point, look up the internet. from now on, we must commit things to github as
much as possible, if possible all of it. you are allowed to rewrite/recreate/redo
anything not properly done."

- The GitHub organization is the ONLY host; the earlier self-hosted host is
  retired after the migration.
- Everything goes to GitHub, private where it must be: the harness, the
  coordination notes, the labs, the specs and the reports.
- Enforcement is server-side: rulesets, required checks, a merge queue, push
  protection, and a least-privilege GitHub App as the door.
- CI and docs are generated from the harness's own sources.
- Anything not done properly may be redone.

A workflow that runs on merge groups must cover every pull request and merge
group it qualifies. If it lists pull-request activity types, it includes
opening, updates, reopening and marking a draft ready for review. CI also
handles a return to draft. On a draft, CI defers substantive jobs before allocating a runner. Marking
the pull request ready starts qualification under its required check names.
Merge groups always run qualification.

A label change can rejudge the visual result for the same commit. GitHub
treats a skipped job as successful, so a workflow that runs on auxiliary
events such as applying or removing a label must keep required jobs out of
those runs. The policy test reads the forge ruleset declarations and checks
job names, required-check caller names and jobs in a locally called reusable
workflow. It refuses a computed job name when it cannot determine whether the
job provides a required result. [Workflow policy](../../tests/public/workflow-policy.test.mjs)

The October 2026 migration record covered hosting this repository on GitHub,
running CI in Actions and publishing its documentation. It also recorded work
still to do on workflow generation, rulesets, the GitHub App and retirement of
the former host. Current implementations are recorded in the
[CI workflow](../../.github/workflows/ci.yml),
[forge declarations](../../engine/src/workflow/forge/declarations.ts) and
[App registry](../../engine/src/workflow/forge/app-registry.ts).
