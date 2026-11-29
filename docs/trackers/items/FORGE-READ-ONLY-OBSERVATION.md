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
evidence: docs/trackers/records/native-observation-command/README.md
---

Implement one native Forge observation command for current pull requests,
issues, merge queue, Pages and the default branch. Reuse the Forge client,
credential broker, pagination, logging, private state and configuration owners.
The current priority is a bounded native invocation on demand through the
existing Forge CLI. The former five-minute deployment intent is historical.
This milestone adds no recurring process, service, timer or scheduled workflow.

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

Preserve the existing pure unit renderer as preparation data. The current
one-shot milestone does not activate it or add a deployment owner. Existing
unrelated automation remains with its current owners.

The same reconciliation retains the declared-versus-live governance drift:
the recorded live rules omit `Rendered pages` and `Commit records` from the
declared required contexts. Report it through the existing Forge plan/audit
owner; do not apply rules automatically or treat an omitted check as waived.

This Task stays open until the requested native observation workflow and its
mechanical controls are complete. The separate native ref-owner continuation
remains open with its existing Git workflow owner.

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

The native `harness forge observe --once` route now composes the existing
configured client, host App custody, registry and one-attempt coordinator.
It reads the configured default branch through the existing repository and
branch-tip readers. The other four surfaces remain explicitly unknown, so
the overall observation is incomplete. The existing `workspaceGit.defaultBranch`
selects the branch; this flow adds no cadence setting or global schema.

The assembled command and library run passed 50 tests with no skips. After a
fixture-only static registration correction, the nine command cases and both
engine TypeScript programs passed again; the unchanged 41-case library was not
rerun for that correction. Normal sync passed. The native CLI case exercises real App
custody and token narrowing against the fake API, including immutable start
before outbound installation lookup and token minting. Its local provenance inputs are
controlled fixtures. The [verification record](../records/native-observation-command/README.md)
retains the original missing-command, timestamp and registration failures, current scope
and remaining limits. This establishes the bounded source implementation,
not live inventory visibility or a full-suite result.

The remaining API readers, visibility proof and shared client's separate
read-only operation gate remain open. The existing branch reader also
refuses slash-containing branch names at its URL boundary. In particular, pagination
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
