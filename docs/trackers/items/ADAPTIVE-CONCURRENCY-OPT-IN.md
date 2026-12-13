---
schema: bridlewise-tracker-item/v1
published: false
id: ADAPTIVE-CONCURRENCY-OPT-IN
type: Task
title: Wire an explicitly configured adaptive queue profile into task clients
state: open
lane: roadmap
owner-role: engine providers
milestone: M3
parent: M3-PROVIDERS
horizon: later
tests: [engine/test/shared-suite/llm-queue-config.test.ts]
evidence: docs/design/adaptive-concurrency.md#verification
opened: 2026-11-29
---

The existing shared client supports opt-in AIMD queue adjustment. Enabled
profiles now bound the actual queue's initial capacity, including when every
completed request produces a hold decision; disabled profiles retain the
configured queue capacity. The private profile schema and effective-default
checks are consumed by the existing public configuration resolver, with a
loopback fixed/adaptive comparison of native output, attempts, retries,
cancellation and queue decisions. This establishes behavior, not a throughput
or coding-quality improvement.

The web runtime still leaves adaptation disabled. Compose the same schema in
the central configuration owner, preserve settings authorization, make task
cache identity depend on the resolved profile, isolate single-shot probes,
and connect actual dashboard state before calling the web behavior available.
See [the scoped design](../../design/adaptive-concurrency.md).
