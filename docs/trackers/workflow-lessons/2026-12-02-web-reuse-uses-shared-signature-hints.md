---
id: L-2026-12-02-web-reuse-uses-shared-signature-hints
date: 2026-12-02
source: Normal chat reuse discovery
kind: tooling
status: acted
acted_in: [server/tools/tools-bridge.ts, server/tools/tool-executor.ts, server/intelligence/intelligence-bridge.ts, tests/prevention/intelligence-bridge-owner.test.ts]
---

## Observation

The web reuse tool described signature-based discovery, but its schema exposed
only a name query and a result limit. The bridge always sent a null signature
to the shared scorer, so same-named candidates could not be ranked using the
signature hint the native implementation already supported.

## Lesson

Expose an existing capability through the complete user-facing parameter path.
Keep ranking in its shared owner and prove that real candidate selection changes,
rather than checking only that an argument was forwarded.

## Change

The existing web tool accepts an optional signature hint and carries it through
the executor and intelligence bridge to the existing reuse scorer. Calls without
the hint and the bridge's existing ownership-gate argument retain their behavior.
The real manifest-backed tool path distinguishes one- and two-parameter functions
with the same name. Reuse scores remain discovery evidence, not compatibility
proof or permission to modify code.
