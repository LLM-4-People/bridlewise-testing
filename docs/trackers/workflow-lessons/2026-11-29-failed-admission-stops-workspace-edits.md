---
id: L-2026-11-29-failed-admission-stops-workspace-edits
date: 2026-11-29
source: refused README claim followed by an unchecked raw edit
kind: guard
status: acted
acted_in: [engine/src/workflow/command-result.ts, engine/src/workflow/workspace-manager.ts, engine/test/workflow/command-dependency.test.ts, engine/test/workspaces/workspace-edit-admission.test.ts]
---

## Observation

A normal workspace extension returned a static ownership conflict. A diagnostic
assertion exited nonzero, but its surrounding orchestration only rendered that
result and then called the raw patch tool. The reporter disclosed the transient
README row and removed that row. The canonical transactional editor was not the
write door used by that incident.

The generic editor checks its caller's supplied write set. That local set does
not prove a live workspace lease. The public manager also has lifecycle calls
that await work after inspecting a record; a pre-write record check alone cannot
exclude those calls from changing authority before the write.

## Lesson

Awaiting a tool result is not successful dependency admission. Require the
outermost native outcome and the canonical command's exact pass, action,
workspace, epoch, root and selected paths before constructing a dependent edit.
A refused scope request grants no authority and must dispatch no edit.

At the normal managed editing door, use the existing lease owner and editor.
Serialize the finite use with canonical lifecycle operations on the same
workspace resource, then recheck current authority at forward and rollback
writes. Preserve historical validation reports; current source and head fences
must continue to reject stale qualification.

## Change

The implementation route is the existing command-result and workspace-manager
owners, the existing transactional editor's gated writer, and the existing
per-workspace publisher resource. Meaningful controls must distinguish an
unchecked continuation from a refused dependency, and a real readiness state
write from an edit serialized through the same lock.

The managed editor and trusted command composition now enforce these checks.
The READY race control demonstrates an edit admitted without serialization; the
fixed managed-edit and existing land whole-file checks pass with the original
recovery binding restored. The first failed combined run remains recorded.

Raw external patch tools, arbitrary filesystem access, older controllers and
callers that bypass this managed door remain outside that boundary. This change
does not claim operating-system enforcement or make caller-supplied evidence
unforgeable.
