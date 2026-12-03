---
id: L-2026-12-02-web-memory-recall-uses-configured-search
date: 2026-12-02
source: Normal web task memory recall
kind: config
status: acted
acted_in: [server/context/memory-bridge.ts, server/kernel/canonical.ts, tests/prevention/memory-store-owner.test.ts]
---

## Observation

The web memory store resolved its configured search engine, but prompt recall
used a separate whitespace matcher. The configured engine did not answer the
search that supplies context to normal tasks.

## Lesson

Carry authenticated, decrypted canonical entries to the existing search owner.
Filter by tenant before ranking and limiting; retrieval relevance remains
discovery evidence rather than permission to act.

## Change

Prompt recall uses the configured native engine and query constructor. A real
encrypted-memory regression distinguishes the old ranking, checks tenant
isolation before limiting, and observes the actual native search call. Empty,
tokenless and unmatched prompts retain no recalled context. This change does
not establish a strategy-quality or performance improvement.

The query constructor crosses the existing span-decorated canonical hub.
The recording-boundary guard is checked alongside the recall regression;
a new consumer does not justify another direct import of that module.
