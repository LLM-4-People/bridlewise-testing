---
schema: bridlewise-tracker-item/v1
published: false
id: CORE-NO-BYPASS
type: Workstream
state: open
lane: floor
opened: 2026-11-11
decisions: [UD-CORE-NO-BYPASS, D-19]
---

## Public obligation

- [UD-CORE-NO-BYPASS — A module cannot bypass core](../../decisions/UD-CORE-NO-BYPASS-a-module-cannot-bypass-core.md) records `implementation: pending` and routes its remaining work to **CORE-NO-BYPASS**.

This record preserves the exact public route identity. Review the linked requirements and existing implementation before choosing the remaining change. An open obligation does not assert that its implementation is absent. Completion requires accepted, source-bound proof through the normal qualification and landing gates.

The [D-19 sensitive temporary-location rule](../../decisions/D-19-temp-root-outside-the-safety-floor.md)
also belongs here. Shared state and temporary allocation, private key/evidence
homes, checkout gate logs and capture source/state must refuse shared temporary
trees before creating files. Acceptance includes symlink and deep bind aliases,
nested mounts beneath a forbidden tree, an independent scratch tmpfs positive,
and refusal when mount facts are unavailable or ambiguous. Effective location
and admission must be exposed read-only through the existing settings/signal
owners. Source changes alone do not close this obligation: independent native
qualification, generated integration and the malicious-module execution
boundary remain required.
