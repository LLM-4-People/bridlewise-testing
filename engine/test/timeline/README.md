# Timeline

The `engine/test/timeline/` folder of the development surface.

## What each file does

- `append-only-enforcement.test.ts` rejects raw SQL updates and deletions of recorded events, evidence documents and causal links.
- `digest-consistency.test.ts` checks stored inline document digests against SHA-256 of their exact text.
- `edge-type-consistency.test.ts` checks that timeline edge names and order match the root policy.
- `ledger-primitives.test.ts` requires execution and timeline ledger writers to import shared constants. It rejects local redeclarations.
- `outcomes-consistency.test.ts` checks that root policy, execution and timeline use the same outcome set.
- `provider-recording.test.ts` covers paired provider-stream recording: teardown, typed iterator failures and unavailable capture evidence.
- `recorded-effect.test.ts` records synchronous and asynchronous effect outcomes while preserving returned values, thrown errors and original promise identity.
- `rollback-record-kind-contract.test.ts` keeps every record kind and event type explicitly classified for rollback, with recorded file effects planned and intent/terminal pairs counted once.
- `rollback.test.ts` restores exact file preimages after a target sequence, preserves original timeline events, and refuses unavailable preimages or incomplete plans before callbacks.
- `timeline-sealing.test.ts` covers protected projections and sealed originals.
  - The sealing owner round-trips empty and multi-chunk content.
  - Typed refusals cover wrong keys, another event or sequence, reordered, truncated or missing chunks, and digests that do not match the original.
  - A secret spanning a chunk boundary appears in no ledger file.
  - Each ledger has one seal key. A lost key is never replaced. A sibling sharing the key refuses to mint a replacement. Opening with a second key is refused. The ledger records a check value, never the key.
  - Every attempt to open a seal is audited with its purpose and outcome, including refused attempts. Original bytes are never written to the audit.
  - Tokens in descriptions are masked. UUIDs and git SHAs remain unchanged. Sensitive names and identities are refused, as is a known migration name under another id.
- `timeline-concurrency-worker.ts` appends the requested record type after receiving the parent's start message.
- `timeline-concurrency.test.ts` checks that eight workers making fifty appends each preserve contiguous sequences and a valid chain.
- `timeline-coverage-counts.test.ts` checks that occurrence counts match seeded totals by event type and record kind.
- `timeline-fidelity.test.ts` checks that recorded events reach the ledger and that the ledger's contents can be read out completely.
- `timeline-integration.test.ts` checks that a session turn leaves no recorded intent without a terminal.
- `timeline-query-batch.test.ts` checks that querying 100 and 300 events takes the same number of SQL executions.
- `timeline-query.test.ts` uses `timeline.queryDefaultLimit` unless an explicit limit overrides it.
- `timeline-recorder.test.ts` records succeeded effect terminals in the timeline store.
- `timeline-spectrum.test.ts` checks event-type and error counts for five events across four time bins.
- `timeline-store-checkpoint.test.ts` reports an incomplete checkpoint while a reader is pinned and retains both events after reopening.
- `timeline-store-invariants.test.ts` derives terminal provenance from the persisted intent and refuses conflicting caller fields.
- `timeline-store.test.ts` keeps recorded events when the database is reopened and reruns migrations safely.
- `timeline-synthesis-facts.test.ts` returns seeded event and token totals in run summaries while leaving absent runs absent.
- `query-plans.test.ts` checks that lineage and pending-intent queries use migration 11's partial `idx_event_log_effect_lineage` index on a store-created ledger, including one ten times larger (SCALE-CR1 C5).
- `recorder-retained-heap.test.ts` checks that ten thousand paired effects retain less than 100 KiB of heap (SCALE-CR1 C6). The persisted recorder keeps no in-memory closure.

## Where it lives and what consumes it

The folder lives at `engine/test/timeline/`.
