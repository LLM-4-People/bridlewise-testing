---
id: L-2026-12-02-indexed-symbol-questions-use-live-code-data
date: 2026-12-02
source: current-head CI feedback and product continuation of indexed symbol questions
kind: tooling
status: acted
acted_in: [src/cockpit/computer/ask.ts, src/cockpit/flow/Flow.svelte, playwright.config.ts, tests/cockpit/e2e/cockpit-boot-owner.spec.ts, tests/cockpit/flow-dock.test.ts, tests/cockpit/cockpit-derivation-owner.test.ts, tests/cockpit/flow-workspace-view.test.ts]
---

## Observation

The existing ranked-symbol browser proof supplied search and Editor responses through route fixtures. It verified the interaction and compact layout, but did not verify the real code index. The published change also imported an engine implementation type into the cockpit and introduced a broad regular-expression assertion; both were refused by existing CI guards. The interface described the ranker's confidence signal as an early stop even though the ranker retains its returned candidates.

## Lesson

Verify a code-intelligence interaction through its real index, transport and file reader. Keep frontend response projections within the cockpit's data boundary. A confidence signal does not justify dropping evidence or describing a truncated search. Preserve the existing ranked order and native keyboard activation of each result.

## Change

The continuation reuses the existing RepositoryMap, BM25 ranking, Broker, findings and Editor doors. It removes the engine type dependency, corrects the confidence explanation, replaces broad assertions with exact statements, and incorporates the existing native Enter handling for focused result buttons.

The browser runner supplies an ephemeral account through the existing environment seed. The real-auth case uses the supported fixture extension to disable retry tracing for login bodies while fixture cases retain their traces. Its project comes from a public sample in an owned temporary directory; the test deletes the registered project before removing its owned directory. Editor comparison selects source spans separately from the decorative line-number gutter.

## Verification

The focused six-file run passed 106 tests with two existing expected-failure controls. The full web type check passed, including client, server, Svelte templates and tests. Independent source review covered the production changes, fixture configuration, cleanup and rendered-line assertion.

Six existing browser cases passed together, including the phone and desktop symbol layout and native keyboard action. The corrected real-index case then passed alone with one worker and zero retries. In the owned app at `127.0.0.1:5173`, `? symbols clamp` returned the actual indexed `src/utils.ts:14` candidate; How showed its ranking and provenance, and Enter opened the file with all displayed source lines matching the sample.

Earlier outcomes remain separate: a missing locked browser prevented launch; a nested worker-scoped trace option prevented collection; and an initial content assertion incorrectly included the line-number gutter. Each subsequent run followed a concrete prerequisite or source correction. No failed outcome is relabeled as a pass.

The live interaction is desktop proof with index readiness established before the composer query. It does not establish cold UI latency, ranking quality, a line-jump feature, global suite runtime, full qualification or protected landing. Normal workspace validation, Ready and delivery remain separate milestones.
