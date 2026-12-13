---
id: L-2026-11-13-custody-preserves-native-attribution
date: 2026-11-13
source: external contributor native attribution review
kind: guard
status: acted
acted_in: [engine/scripts/verification/sign-off.ts, engine/test/verification/sign-off.test.ts, docs/decisions/GH-IDENTITY-an-agent-commit-carries-no-personal-identity.md]
---

## Observation

Git resolved a contributor's configured author and committer correctly, but
the shared commit judge treated an agent custody marker as a mandate to
replace both roles with the project's identity. A correctly signed-off native
commit was refused at the pending-hook and range-reader doors. A mixed
project-domain role triggered the same substitution without a marker.

## Lesson

Custody, attribution and verified publication are separate facts. A local
ownership mark cannot supply an identity or excuse DCO. Apply a publication's
stronger signature and attribution contract only to the verified publication
whose evidence establishes it.

## Change

The existing shared judge requires a native commit's actual committer DCO
while preserving its per-role attribution. The custody marker remains
observable. Real configured Git commits and both judging doors cover the
valid path, mixed roles and missing or misplaced DCO. Existing verified
project-publication signature checks, unsupported human web-editor behavior
and publication privacy controls remain covered at their actual boundary.
The richer App-author and account proof retained in C7 ancestry remains a
separate unlanded goal.
