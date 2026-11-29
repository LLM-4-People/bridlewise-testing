---
id: L-2026-11-29-native-observation-command
date: 2026-11-29
source: Existing observation library and native Forge CLI composition
kind: guard
status: acted
acted_in: [engine/src/workflow/forge/cli.ts, engine/src/workflow/forge/configured-forge.ts, engine/src/workflow/forge/observation.ts, engine/src/workflow/forge/observation-cli.ts, engine/test/forge/observation-cli.test.ts]
---

## Observation

A callable library and a rendered command operand did not make a supported
native command. The original focused CLI regression reached the existing
dispatch and received `forge_usage` for `observe --once`. Independent source
review also exposed a valid seconds-only upstream timestamp rejected by a
local-clock formatting rule, and a start assertion that proved only the
mutable selector rather than immutable start publication.

## Lesson

Finish the existing entry point, configuration and credential composition
before describing a workflow as usable. Preserve unknown surfaces and the
original failure while qualifying the useful bounded invocation.

## Change

The existing Forge dispatch calls the one-attempt coordinator with a narrowed
read token. The local context reuses the existing default-branch setting and
native Git/registry owners, deriving a tree from the captured immutable commit.
The adapter accepts valid upstream ISO representations, preserves null metadata
and refuses malformed timestamps. Outbound assertions require the immutable
start to be published. The assembled two-file run passed 50 tests. After the
fixture-only static registration correction, all nine command cases and both
engine type programs passed again. The [verification record](../records/native-observation-command/README.md)
keeps the earlier failures and the bounded evidence. Four observation surfaces
remain unknown; no recurring process is activated.
