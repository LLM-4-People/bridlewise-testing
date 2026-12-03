---
id: L-2026-11-29-project-membership-outcomes
date: 2026-11-29
source: independent source review of existing-issue Project membership
kind: tooling
status: acted
acted_in: [engine/src/workflow/forge/projector/apply.ts, engine/src/workflow/forge/projector/github-store.ts, engine/src/workflow/forge/projector/operation-journal.ts, engine/src/workflow/forge/projector/membership-command.ts, engine/test/forge/github-store.test.ts, engine/test/forge/projection-operation-journal.test.ts, engine/test/forge/membership-command.test.ts]
---

## Observation

A native membership add can return an item ID before its later readback or local evidence write fails. A new Store instance originally lost that expected ID; equal logical membership fields could then hide a different native item. Source review also found that non-enumerable fields passed an observation check but disappeared during cloning, that parser failure handling could copy the original unparsed ID into error details, and that a completed journal result could omit a retained native event.

Membership-only reads also inherited the issue projector's complete relations query even though they needed only the existing adoption and native identity facts. An initially proposed source check used the configured default branch instead of resolving the operation's actual upstream target.

## Lesson

A native effect and the evidence describing it have separate endings. Retain each known sanitized native identity before readback, preserve the original observation across process and source changes, and bind completion to the exact intent, selected objects, policy and evidence set. A genuine failed read may have no projection receipt; represent that failure directly. An observed attempt's closure is distinct from satisfying its goal.

## Change

The existing GitHub Store owns membership reads, idempotent adds and native-ID readback checks. Its exact observation parser admits enumerable own data before cloning or error-detail retention. Restored identities use the same readback owner within the pending attempt and prevent its unresolved return from being overwritten by a new add. Explicit failed settlement preserves the old outcome; a separately requested current operation uses the genuine baseline and existing foreign-edit policy, so historical physical IDs do not become a permanent static refusal. The existing adoption parser still checks the complete issue census, while membership-only calls omit unrelated relation reads and issue-field construction.

The command host resolves the explicit local target through the existing upstream and forge-repository owners, computes the existing confined projection, and passes only selected source-adopted membership objects to the shared apply algorithm. The immutable receipt owner stores intents, observations and genuine receipt-or-readonly-failure outcomes. Exact evidence pins, source and policy checks, retained baselines and native identity continuity are covered by focused regression cases. No Project status, field value, issue body or visibility ownership is added.
