# Runtime

An interactive session keeps the conversation history, sends requests through a provider adapter and dispatches tool calls through a registry. The runtime also starts process logging and records actions on the harness timeline.

## What each file does

- `admitted-node-runtime.ts` pins the Node executable and binds its identity and the configured principal to an operation. The binding lasts until the operation finishes, including asynchronous work.
- `agent-tools.ts` exposes configured agent profiles, delegates a task to an agent and reports the state of agents run in the session.
- `capability-negotiation.ts` derives the capabilities a model request needs, then selects a compatible protocol and reports any unavailable preferences.
- `cli-debug.ts` calls the process fault policy before configuring logging at CLI and worker process entry. A lost rejection or guarded callback fault sets exit status 70 and lets those processes drain. If the configuration is unreadable, `bootstrapProcess({ role })` uses the defaults for audit logging, redaction and stderr output so the tool can report its configuration error. An already configured host keeps its log settings.
- `entry-point.ts` compares a module's real path with the program Node was asked to run. It uses only Node built-ins, so tools such as the docs-link checker can use it without loading the CLI. The bootstrap also re-exports `isEntryPoint`.
- `event-state.ts` interprets Chat Completions chunks and Responses events, tracking what each stream has delivered and when it ends.
- `extension-tools.ts` lists the entries in the session's extension manifest.
- `git-tools.ts` registers tools for status, diffs, history, branch creation and commits when workspace Git is configured.
- `harness-bootstrap.ts` registers the harness exposure catalog and connects recorded effects and completions to the timeline ledger.
- `intelligence-tools.ts` builds the repository map on first use and exposes symbol search, reuse candidates and dependency information for the session.
- `interactive-session.ts` keeps message history and token totals across turns. It calls the provider and executes requested tools within the configured iteration limit.
- `response-turn.ts` freezes each request and waits for the observer before yielding a provider event. It preserves native output and failure evidence for the host and lets the host release the receipt when the turn ends.
- `governed-tool-dispatch.ts` checks an entire batch of completed tool calls before sending them to the executor or registry.
- `orchestrator-tools.ts` delegates a set of tasks to configured agents and returns the plan's results, including write conflicts.
- `provider-adapter.ts` translates chat requests for the native Responses client and exposes streaming and collected completions.
- `quality-tools.ts` runs the applicable language checks over selected files or the repository and reports their diagnostics. The session tool and post-edit hook share the runner.
- `runtime-capabilities.ts` reads the Unicode and ICU versions reported by the running Node process.
- `runtime-config.ts` reads the runtime settings from the central configuration and resolves provider, model and tool defaults.
- `sse-parser.ts` frames server-sent events from decoded text chunks. It handles line endings, reconnect metadata, configured size limits and the end-of-stream marker.
- `tool-args.ts` validates required and optional strings, booleans and bounded positive integers supplied to tools.
- `tool-registry.ts` registers tool definitions and handlers, looks them up by name and dispatches calls. The built-in filesystem tools read within the repository root.

## Where it lives

Production code lives in `engine/src/runtime/`. The tests exercise session behavior and the provider and tool contracts. [Runtime tests](../../test/runtime/README.md)

Provider failures keep their native `LLMError`, code and observed HTTP status. A failed Responses turn keeps its recorded failure if an observer rejects, the operation is aborted or the stream ends with a generic error. Unknown session failures use a fixed diagnostic. A native `llm_misalignment_policy_violation` stops later turns on the same session or agent instance before they can change history, run hooks or call the provider. Restoring a persisted conversation still requires validation by the host.
