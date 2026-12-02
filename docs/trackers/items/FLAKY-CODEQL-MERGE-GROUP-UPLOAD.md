---
schema: bridlewise-tracker-item/v1
published: false
id: FLAKY-CODEQL-MERGE-GROUP-UPLOAD
type: Flake
state: closed
resolution: completed
lane: flaky-burn-down
evidence: repo:actions/runs/43679737542
gh: issue-746
opened: 2026-10-29
closed: 2026-11-29
---

The merge-group CodeQL results-upload race reported in [issue #746][repo:issues/746] is fixed by [pull request #748][repo:pull/748], merged as `d7a9709188f2e9379d971bf191f92130d70878a7` with fix commit `e6011dc8495776d51f140d2fdcee72125f00cd16`. The Analyze action disables SARIF results uploading for merge groups while other events retain their uploads. The workflow policy guard covers restoring that upload and weakening either upload guard; its complete test file remains byte-identical to the merged fix at main `46fa2c6078a55099046f63dc05b73a7eec6b86c1`.

The fix's stated closure condition is met by successful merge-group [run 43679737542][repo:actions/runs/43679737542] at that main commit: job `132707547491`, attempt 1, Analyze step 4 succeeds and its inputs show `upload: never` at `2026-11-15T05:08:16.1476414Z`. This evidence concerns the SARIF results-upload input; database uploads and SARIF export are separate. The PR records 19 passing workflow-policy tests and failing controls for the old behavior. This resolution does not clear an engine or web flaky-memory ledger suspect.

This record adopts the existing report; its reporter title and original text remain GitHub-owned. The record marks the fix completed. Live GitHub closure still requires the canonical projector's scoped publisher invocation and verified readback; landing this record alone does not claim that invocation occurred.

<!-- BEGIN GENERATED: repository links, from the repository identity (harness sync; engine/src/workflow/forge/repository-identity.ts) -->
[repo:actions/runs/43679737542]: https://github.com/LLM-4-People/bridlewise-testing/actions/runs/43679737542
[repo:issues/746]: https://github.com/LLM-4-People/bridlewise-testing/issues/746
[repo:pull/748]: https://github.com/LLM-4-People/bridlewise-testing/pull/748
<!-- END GENERATED: repository links -->
