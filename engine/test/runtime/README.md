# runtime

These tests exercise a session from its first provider request through tool calls, timeline recording and the final response. Smaller suites cover individual adapters, stream formats and configuration choices.

## What each file does

- `admitted-node-runtime.test.ts` checks the configured principal and executable identity, the lifetime of the admission record and which durable file operations require an active runtime.
- `agent-tools.test.ts` lists configured profiles, delegates tasks and checks the agent state and metrics reported by the session.
- `cli-debug.test.ts` starts a CLI process and observes a sweep audit event on stderr. It also scans entry points, including the commit guard, farm child and long-task unit, to check that they call the bootstrap first or have a declared exception.
- `cli-help.test.ts` checks top-level help, help for individual commands and the error reported for an unknown subcommand.
- `extension-tools.test.ts` checks the contents of empty and populated extension manifests and verifies that the registry exposes only the read-only listing tool.
- `git-tools.test.ts` checks which Git calls each tool issues, how it handles arguments and how it bounds diff summaries.
- `integration.test.ts` runs sessions with the registry, editor, privacy rules and metrics collector, then checks the resulting timeline events and tool outcomes.
- `intelligence-tools.test.ts` checks symbol searches, repository-map counts, reuse candidates and dependency queries against a fixture repository.
- `interactive-session-intent-recording.test.ts` checks that a provider request records its intent with or without an abort signal and that the signal leaves the intent hash unchanged.
- `interactive-session-recording-failures.test.ts` makes timeline recording fail and checks the failure count. It expects one warning at the configured debug sink, or on stderr when logging is unconfigured.
- `interactive-session.test.ts` exercises multi-turn history, streamed replies, tool execution and the errors a session returns to its caller.
- `makora-smoke.test.ts` verifies that the shipped configuration declares no providers and leaves the default provider and model unset. It checks the errors for an unconfigured provider and an empty API key.
- `orchestrator-tools.test.ts` submits task lists and checks plan results, bounded agent answers and the handling of empty or malformed tasks.
- `privacy-read-file.test.ts` reads files through the registered tool and checks that it redacts credentials while preserving ordinary text.
- `provider-adapter-contract.test.ts` applies the same contract to the adapter with a mock transport and to a fake adapter. It also checks the types of stream events.
- `provider-adapter-redaction.test.ts` inspects outgoing requests to verify that the adapter masks its API key in message content and tool-call arguments while preserving adjacent text.
- `provider-adapter-saferead.test.ts` checks cancellation and HTTP error status when an error body cannot be read, and which provider details can safely reach a diagnostic.
- `provider-adapter-security.test.ts` checks that request bodies carry the model and messages while excluding the API key, including on retries.
- `provider-adapter.test.ts` exercises streamed and collected completions, including content, tool calls, token usage and finish reasons.
- `quality-tools.test.ts` runs the quality tool on clean and broken files and checks that the TypeScript pack is registered by default.
- `runtime-config.test.ts` checks provider and model selection, missing configuration and the accepted ranges for generation settings.
- `responses-execution.test.ts` drives the CLI and agent through Responses turns, checking native output replay, governed tool batches, cancellation, partial results and final refusals.
- `sse-parser.test.ts` splits server-sent events across chunks and tests line endings, field limits, the end marker and incomplete events at EOF.
- `tool-args.test.ts` exercises required values, defaults, type errors and numeric and string boundaries for tool arguments.
- `tool-choice-config.test.ts` checks how the configured default tool choice reaches session options and verifies all three allowed values.
- `tool-registry-contract.test.ts` checks the registry's definitions, names and size after registration, including whether returned definitions are frozen.
- `tool-registry.test.ts` exercises registration, lookup and execution, including repository path checks and the byte limits on file reads.

## Where it lives and what consumes it

The engine test runner discovers these suites under `engine/test/runtime/`. For the production files each suite exercises, see the [runtime guide](../../src/runtime/README.md).
