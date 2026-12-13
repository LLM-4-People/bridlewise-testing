# Agents

The agent domain: the agent type registry, the agent state store, and the contracts for delegated and background work.

An orchestrator exposes its registered types through `orchestrator.agentTypeRegistry`.
Call `registeredTypes()` on that registry to list the type IDs, then `get(id)` to
read a type's `description` and `executionMode`. The built-in definitions are
[call and return](./agent-type-call-return.ts) and [background](./agent-type-background.ts).

## What each file does

- `agent-config.ts` resolves agent profiles and provider models from configuration, checks capabilities, and detects overlapping write sets.
- `agent-runtime.ts` runs one agent task through a bounded loop of provider turns and tool calls, recording the turns in the timeline.
- `agent-state.ts` records agent lifecycle changes and turns, and rebuilds agent state from recorded timeline events.
- `agent-type-background.ts` starts an agent in the background and gives the caller a handle to check its status, retrieve the result, or cancel the run.
- `agent-type-call-return.ts` defines the synchronous agent type. The caller waits for the task to finish and receives its result.
- `agent-type-registry.ts` registers agent types, rejects duplicate or unsupported IDs, and resolves a profile to its execution type.
- `agents-config.ts` sets operational defaults, including the agent timeout and limits on recent turns and timeline events.
- `index.ts` re-exports the public configuration, runtime, state, type registry, orchestration and workspace inspection APIs.
- `orchestrator.ts` plans task dependencies, checks for conflicting write sets and dispatches each task through its agent type.
- `stigmergy-coordination.ts` publishes signals such as blockers and progress to the shared awareness store, and retrieves signals by agent or task.
- `workspace-peek.ts` returns a read-only snapshot of an agent's state, recent turns and timeline events.

## Where it lives

The folder lives at `engine/src/agents/`.
