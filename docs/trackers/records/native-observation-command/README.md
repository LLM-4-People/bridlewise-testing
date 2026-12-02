# Native on-demand Forge observation

The developer-preview command is `harness forge observe --once`. It uses the
existing [Forge dispatch](../../../../engine/src/workflow/forge/cli.ts),
[configured client and local context](../../../../engine/src/workflow/forge/configured-forge.ts)
and [one-attempt coordinator](../../../../engine/src/workflow/forge/observation.ts).
The [command adapter](../../../../engine/src/workflow/forge/observation-cli.ts)
reuses the repository singleton, branch-tip reader and durable journal.

The first supported surface is the default branch. The command selects the
existing `workspaceGit.defaultBranch`, requires a clean committed source
context, and mints a host agent App token narrowed to one repository and
`contents: read` plus `metadata: read`. Durable start precedes outbound installation
lookup, token minting and resource reads. Pull requests, issues, merge queue and
Pages remain explicitly unknown, and the whole observation remains incomplete.
There is no new cadence setting or timer activation.

## Validation

The native test door ran exactly the two affected files:

```bash
node --experimental-strip-types scripts/tooling/test-guards.ts test/forge/observation.test.ts test/forge/observation-cli.test.ts
```

The assembled run recorded 50 passed, zero failed, zero skipped. Normal sync
then refused two test-registration tables that its static inventory could not
read. The correction changes only those tables to labelled literal scenarios;
all nine command cases passed again, their discovered names match the runtime
names, and both production and test TypeScript programs passed on that final
source. The unchanged library's 41 cases were not rerun for that fixture-only
correction. The final sync passed. The CLI fixture uses
the real dispatcher, App custody and token minting against the fake API; its
local provenance values are controlled. These results do not qualify a live
installation, a global inventory, the complete engine suite or a performance
improvement.

The original real CLI regression returned `forge_usage`. A later focused
before run also reproduced rejection of a valid seconds-only timestamp.
Those failures remain retained. The repaired projection accepts valid ISO
representations, preserves null and rejects malformed timestamps. Both outbound
checks require immutable start publication. Supplied legacy observation
settings retain their existing validation; a one-shot requires no cadence.

Independent source slices checked the adapter and assertions, legacy settings
compatibility, native commit/tree and registry attribution, and existing client
compatibility. Normal preserving one-path handoffs retained donor source and
index bytes before the receiver was edited. These reviews do not award a
normal workspace, CI or merge verdict.

## Remaining limits

The shared branch reader currently refuses branch names containing `/` at the
existing URL boundary. Other surfaces need their own qualified inventory
readers and effective visibility proof. The source hash records native
commit/tree context; it is not a sealed loaded application image. The existing
pure unit renderer remains preparation data. The parent observation Task stays
open.

## Retained evidence

The generated [evidence manifest](evidence-manifest.json) records the immutable
objects in the normal evidence store. Raw copies are kept out of git.

- Assembled two-file run, 50 passed: `evidence:docs/trackers/records/native-observation-command/evidence/assembled-observation-v4.log`.
- Both engine type programs at assembly: `evidence:docs/trackers/records/native-observation-command/evidence/assembled-engine-types-v4.log`.
- Final nine command cases: `evidence:docs/trackers/records/native-observation-command/evidence/native-observation-final-v5.log`.
- Static name discovery: `evidence:docs/trackers/records/native-observation-command/evidence/static-test-discovery-v5.json`.
- Final type programs: `evidence:docs/trackers/records/native-observation-command/evidence/final-engine-types-v5.log`.
- Retained sync refusal: `evidence:docs/trackers/records/native-observation-command/evidence/harness-sync-v1.json`.
- Independent fixture correction review: `evidence:docs/trackers/records/native-observation-command/evidence/fixture-registration-review-v5.json`.
- Successful registration sync: `evidence:docs/trackers/records/native-observation-command/evidence/harness-sync-v2.json`.
- Causal missing-command and timestamp failures: `evidence:docs/trackers/records/native-observation-command/evidence/native-before-corrections-v2.log`.
- Applied source binding: `evidence:docs/trackers/records/native-observation-command/evidence/source-application-v4.json`.
- Preserved independent source review scope: `evidence:docs/trackers/records/native-observation-command/evidence/independent-v4-source-reviews.json`.
- Actual-owner consumer compatibility: `evidence:docs/trackers/records/native-observation-command/evidence/owner-consumer-compatibility.json`.
- Configured helper handoff conservation: `evidence:docs/trackers/records/native-observation-command/evidence/configured-loan-review.json`.
- Generated ignore handoff conservation: `evidence:docs/trackers/records/native-observation-command/evidence/ignore-loan-review.json`.

Retrieve an object on a machine holding the store through the normal command:

```bash
cd engine
node src/cli.ts harness evidence materialize docs/trackers/records/native-observation-command/evidence/native-observation-final-v5.log
```

The manifest also retains the earlier compiler, adapter and CLI failures and
complete handoff intervals. A historical failed validation report remains
preserved before its normal lease-change invalidation; it is not restored or
relabelled as a current pass.
