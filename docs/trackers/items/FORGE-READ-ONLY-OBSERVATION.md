---
schema: bridlewise-tracker-item/v1
published: false
id: FORGE-READ-ONLY-OBSERVATION
type: Task
title: Observe GitHub through one durable read-only workflow
state: open
lane: floor
owner-role: engine
area: [forge]
opened: 2026-11-15
---

Implement one native Forge observation command for current pull requests,
issues, merge queue, Pages and the default branch. Reuse the Forge client,
credential broker, pagination, logging, private state and configuration owners.
The requested initial cadence is five minutes, configured once and shared by
the command and its generated user timer. This is a new current workflow; it
does not claim to recover Claude's former recurring process.

The observer must enforce read-only repository operations with an explicitly
narrowed read token. It reports incomplete populations, unavailable permissions,
stale or unknown facts and distinct authored versus tested commits. It never
pulls or merges a checkout, mutates GitHub, reruns tests or substitutes another
principal after a refusal.

Persist an attempt before outbound reads and keep completed receipts authoritative
when publishing a summary fails. Retain each surface's previous complete data
with its original success timestamp; never present it as the newest attempt or
conceal a later failure. Status is read-only;
fake clock and API controls must prove pagination, scope, freshness and failure
behavior. Qualify the affected existing files, engine types and normal workspace
gates, with independent review, before promotion.

Generate one user service and timer from the qualified source and configuration.
Install or start them only after the exact units, maintained runtime and normal
source promotion are independently verified. Preserve the unrelated Gitea runner
and coordinate the existing observer so there is one recurring owner.

The same reconciliation retains the declared-versus-live governance drift:
the recorded live rules omit `Rendered pages` and `Commit records` from the
declared required contexts. Report it through the existing Forge plan/audit
owner; do not apply rules automatically or treat an omitted check as waived.

This Task stays open until the requested observation workflow, its mechanical
controls and its reviewed recurring deployment are complete. The separate
native ref-owner continuation remains open with its existing Git workflow owner.

## Implementation progress

The callable library exposes `observeOnce` with caller-admitted read ports and
`createObservationJournal` backed by the existing repository registry. Status
uses `inspectObservationState` and payload access uses `readObservationPayload`;
these do not create a second GitHub client. `renderObservationUnits` produces
preparation data for the future native command, not a currently installed or
executable observation service.

The first complete library run recorded 27 passes and 14 failures. Thirteen
failures exposed a production receipt-framing mismatch; one exposed
replacement-string dollar escaping. After repairing those causes, the same
41-test whole file and engine production/test types passed on 2026-11-29.
The original failures remain retained. Native reader permissions, population
completeness and deployment are outside that library qualification. GraphQL
package/lock changes were generated and remain preserved future client-gate
work; this library milestone does not import or publish that unused dependency.

Native API readers, the shared client's read-only gate, CLI/configuration wiring
and the complete recurring deployment remain open. In particular, pagination
exhaustion proves only that the selected principal saw no next page. The
observed read App returned 69 pull-request resources and no issue resources,
while the same public testing repository declared 538 open combined resources
and an independently paginated public view found 469 issues plus 69 pull
requests. The product repository independently had 8 issues plus 5 pull
requests. This is a permissions/visibility completeness contradiction, not
proof of zero issues. The future issues projection must bind effective required
permissions and principal/purpose visibility, reconcile comparable declared
counts, and preserve unknown/partial/refused facts rather than manufacture
zero or global completeness. Pagination exhaustion and inventory completeness
remain distinct. ETags and retained results stay scoped to the same principal;
production must not silently try fallback credentials. Source provenance names the
immutable commit/tree context and the maintained runtime binding; it does not
claim a sealed application image. Missing, dirty or contradictory activation
inputs stay unknown or refused while recorded status remains readable.

If observation later reads job-step payloads, bind the current job, attempt and
semantic step identity before reading. A remembered step number does not prove
what the step did. Current metadata observation does not imply payload coverage.
