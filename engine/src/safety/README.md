# Safety

Before a tool runs, the tool-call gate checks the request against the tools available to the model. During a task, detectors compare the model's claims, searches and edits with the source and the stated goal. An investigation can turn a finding into a question for the user.

## What each file does

- `bandaid-ast-detector.ts` parses edit fragments and flags syntax patterns such as a catch block that discards an error.
- `bandaid-config.ts` resolves the thresholds, patterns and tool settings used to assess edits, workarounds, goal changes and skipped steps.
- `bandaid-detector.ts` checks recorded edits for structural patterns and learned comment markers, and compares an edit with a known root-cause fix when one is supplied.
- `bandaid-exposure.ts` registers the detector's signals, actions and settings and updates them with the latest findings and learned patterns.
- `bandaid-pattern-learner.ts` examines comments in repository sources to learn how the project marks suppressed checks and deferred fixes.
- `bias-config.ts` defines the supported bias types and resolves their detection and prevention settings.
- `bias-detector.ts` records searches, reads, answers and code suggestions to identify patterns such as one-sided searches and uneven file coverage.
- `bias-preventer.ts` turns bias findings into prompts and proposed tool calls, such as a search for evidence against the current hypothesis.
- `deviation-detector.ts` compares recorded work with the original goal to flag turns spent on unrelated files or topics.
- `hallucination-config.ts` resolves which checks apply to model responses and the settings used to match claims against source evidence.
- `hallucination-detector.ts` extracts references from model responses, checks them against a codebase index and reports ungrounded claims and suggested corrections.
- `hallucination-semantic.ts` builds an index of function signatures and compares claims about parameters, return types and asynchronous behavior with the source.
- `index.ts` exposes hallucination checks and collects bias and bandaid findings through `createSafetyModule`.
- `investigation.ts` evaluates findings in context and records whether a workaround is necessary, unnecessary or needs user action.
- `pause-ask.ts` combines findings that need user action into a single question and represents the task's paused or running state.
- `safety-config-section.ts` defines the safety configuration schema and reports settings that violate the required tool-call or event-feed safeguards.
- `shared-helpers.ts` identifies statement nodes and measures comments and statements for structural checks.
- `step-skip-detector.ts` flags edits that lack a preceding read and checks completed tasks against any steps configured for their task type.
- `tool-call-gate.ts` checks a batch of proposed calls against the admitted tool definitions and returns structured errors for blocked calls before dispatch.
- `workaround-detector.ts` records tool calls and edits to identify manual substitutes attempted after a tool fails or is unavailable.

## Where it lives

The safety modules live in `engine/src/safety/`.
