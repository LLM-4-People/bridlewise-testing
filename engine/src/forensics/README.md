# Forensics

A forensic event can carry raw captures. Its redacted projection contains metadata suitable for inspection. The outbox tracks the evidence required to authorize forwarding and checks the receipt against that evidence.

## What each file does

- `forensic-contracts.ts` defines the schemas for events, captures, projections, receipts and outbox commands, and publishes a hash of the generated schema bundle.
- `forensic-crypto.ts` seals and opens payloads, creates keyed indexes and verifies the hashes and authentication codes in a ledger chain.
- `forensic-normalization.ts` converts bytes, ordered headers, streams, tool outputs and errors into the capture forms used by forensic records.
- `forensic-projection.ts` extracts permitted metadata and keyed indexes from an event and checks the resulting projection for data leakage.
- `forensic-state.ts` advances an event through the outbox, authorizes forwarding after evidence is committed and verifies that the receipt matches the committed evidence.
- `forensic-structural.ts` supplies the policy limits on nesting depth and node count when taking a snapshot of forensic input.
- `offline-contracts.ts` identifies the offline protocol implementation by its schemas, requirements and module revisions, and publishes its contract hash.
- `offline-forensics.ts` identifies the offline forensic implementation by its policy, schemas, requirements and module revisions. Its identity records storage and transport as unavailable.

## Where it lives

The forensic modules live in `engine/src/forensics/`.
