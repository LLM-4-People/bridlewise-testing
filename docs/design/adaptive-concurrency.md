# Opt-in adaptive concurrency

Bridlewise is an experimental developer preview. This work qualifies an
existing request-queue behavior; it does not establish better coding outcomes,
provider throughput or production readiness.

## Current behavior and this milestone

The shared LLM client already owns an AIMD controller. An explicitly configured
client can lower concurrency after errors or slow responses and raise it after
calm windows. Enabled clients now apply the controller's bounded initial
capacity to the actual request queue before its first request. Previously the
controller could report a bounded value while the queue retained an
out-of-range initial capacity through hold decisions. Disabled clients retain
their configured queue capacity. Provider requests, models, retry policies,
tool permissions and the disabled default are unchanged.

`engine/src/shared/llm/config.ts` owns the private strict adaptive profile
schema consumed by the client's existing public configuration resolver. The schema
applies the existing defaults before checking the floor against the ceiling
and fast latency against slow latency. Previously a partial profile could
resolve to contradictory bounds, and a null profile could throw an unrelated
JavaScript exception. The input type derives from this schema. Existing public
resolve/validate APIs remain the configuration boundary; this milestone adds
no public schema surface without a current consumer.

A causal regression sends a real loopback request through the queue and
observes hold decisions with no subsequent increase or decrease. It covers
initial capacity above the enabled ceiling, below the enabled floor, and the
same profiles disabled.

The existing loopback client test compares fixed and adaptive profiles with
the same scripted provider responses. Every task receives one rate-limit
response followed by its normal native response. The test checks identical
provider input, output, usage, attempts and retries, refusal of a request
cancelled before dispatch, and different bounded queue-capacity decisions.
Latency does not select the fixture's decisions. This is a behavioral
comparison, not a throughput benchmark or proof of an optimal profile.

Run the comparison through the engine's normal test door:

```bash
cd engine
npm run test:unit -- '--test-name-pattern=adaptive profiles|fixed and adaptive profiles' test/shared-suite/llm-queue-config.test.ts
```

## Verification

The 2026-11-29 local qualification used Node 24.20.0 and the existing loopback
provider, with no paid provider calls or private corpus. The new profile
regressions first failed on contradictory effective bounds and a null input.
The initial-queue regression independently failed after a real request left
the queue at 8 despite an enabled ceiling of 2 and a hold decision.

After the corrections, the complete existing queue test file passed 37/37,
both engine TypeScript programs passed, and the canonical governed-source
checker reported no violations for the two changed runtime modules. The
fixed/adaptive replay retained identical requests, output, attempts, retries
and usage; its observed queue capacities were `[8, 8, 8, 8]` and `[4, 2, 2, 2]`.
These are behavior results. The file's incidental timing output is not a
measured performance improvement.

An independent correctness reviewer and a static-review peer accepted the
frozen six-file source subject. Their assessment does not replace the normal
workspace, exact-head review, CI or merge gates. The review made no raw-index
equality claim because its initial status read did not explicitly disable
Git's optional index refresh.

Normal synchronization then passed registration, both generation phases,
bundle construction and the harness check. The tracker item names its
existing milestone and provider workstream; the roadmap projection is
current. This is not a full-suite, CI or merge receipt.

The raw records are stored through the evidence owner, with their immutable
bindings in [the evidence manifest](evidence-manifest.json). These are object
locators, rather than website URLs:

- Profile failures before correction: `evidence:docs/design/evidence/adaptive-concurrency/before-effective-profile.log`
- Initial queue failure before correction: `evidence:docs/design/evidence/adaptive-concurrency/before-initial-queue.log`
- Final complete queue-file result: `evidence:docs/design/evidence/adaptive-concurrency/after-queue-file-initial-bound.log`
- Final engine typecheck result: `evidence:docs/design/evidence/adaptive-concurrency/engine-typecheck-initial-bound.log`
- Canonical source-check result: `evidence:docs/design/evidence/adaptive-concurrency/governed-source-initial-bound.log`
- Frozen source and retained-attempt bindings: `evidence:docs/design/evidence/adaptive-concurrency/author-subject-4a25ef526f0a30370d64195852c6fbe4e3a9817a25d8116a04ba9f644ee7bab2.json`
- Independent correctness assessment: `evidence:docs/design/evidence/adaptive-concurrency/independent-correctness-15235f9b3077a9830b1f2ee612b35a5110cb200da9aae6c188a3b8e78bc6fcf8.json`
- Normal synchronization result: `evidence:docs/design/evidence/adaptive-concurrency/sync-after-record-correction.log`

On a machine holding the evidence store, retrieve a record through the normal
evidence command, for example:

```bash
cd engine
node src/cli.ts harness evidence materialize docs/design/evidence/adaptive-concurrency/after-queue-file-initial-bound.log
```

## Follow-up at the existing configuration owner

The web runtime still uses the disabled default. Wiring the profile into that
runtime is a separate milestone requiring the central configuration owner's
file scope. No additional configuration source is introduced here.

1. Export and compose the same schema as an optional `runtime.adaptive` section in
   `engine/src/kernel/config-contracts.ts`. Preserve an absent section as
   absent. The existing authenticated settings write path must validate the
   whole document before persistence. Add malformed, nonfinite, partial and
   cross-field cases at the existing configuration tests. Qualify that real
   exported consumer through the governed-source analyzer; do not duplicate
   the profile rules or exempt its schema from analysis.
2. Read the normalized section through `server/kernel/harness-config.ts`.
   Make no implicit enablement or provider/model substitution. Use the
   existing schema-driven settings surface and its authorization.
3. Pass the profile only to task clients at `server/llm/llm-bridge.ts`'s
   existing authenticated credential constructor. Include the resolved
   profile in the task-client cache identity. Keep older clients available
   until the existing ownership/retirement path releases their responses;
   a profile change must not mutate an active stream or discard its state.
4. Keep connection probes single-shot, nonadaptive and in their separate
   cache. An adaptive-profile edit must not invalidate or replace a probe
   client, and a probe must not become the dashboard's active task client.
   Retain the existing credential, header and transport identity checks for
   both roles.
5. Reuse the existing exposure catalog. Bind adaptive settings to the central
   settings writer and read actual queue/controller signals from the active
   task client. Distinguish configuration for subsequent clients from the
   state of an already-running client. Catalog-only setters are insufficient.

The follow-up must prove cache reuse and separation, profile rotation during
an active stream, probe isolation, unchanged retry and cancellation behavior,
settings authorization and truthful dashboard state. A cost or throughput
claim additionally needs a recorded controlled workload comparison with equal
requests, output checks and budgets. Do not change the disabled default based
on the scripted behavior comparison.

## Relationship to controlled evolution

Runtime adaptation selects queue capacity within an approved profile. It does
not grant authority to modify installed harness files, the authorization
gate, audit integrity, update verifier or rollback controller. Autonomous
installation changes remain subject to the existing privileged-evolution
requirements and independent approval. This milestone does not implement or
claim the complete privileged update broker.
