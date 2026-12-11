# Writing policy

Runtime and source checks share the engine's pure writing matcher and vocabulary.
The public adapter here retains the existing Markdown grammar and import path.

## What each file does

- `policy.ts` owns source markup roles, adapts authored labels and Markdown to the shared matcher, and preserves its public exports.

The canonical [vocabulary](../../engine/src/shared/writing-config.ts) and
[matcher](../../engine/src/shared/writing-policy.ts) also serve the engine's
runtime producers. The [writing decision](../../docs/decisions/WRITING-STYLE-human-facing-text.md)
explains how staged changes and Git trees are checked.
