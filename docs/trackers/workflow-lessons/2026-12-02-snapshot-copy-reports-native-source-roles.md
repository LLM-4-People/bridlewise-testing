---
id: L-2026-12-02-snapshot-copy-reports-native-source-roles
date: 2026-12-02
source: Repeated FC-E002 native snapshot-copy failure and pinned Node 24.20 source review
kind: guard
status: acted
acted_in: [engine/test/support/planned-node-test-evidence.ts, engine/test/foundation-cascade.test.ts]
---

## Observation

Node's native recursive copy can report the destination parent when copying a
regular child fails. An ENOENT message naming `.git/objects` therefore does not
prove that directory was absent or identify a deleting actor. The existing
controlled diagnostic failure was injected after a successful native copy; it
proved observability and error preservation, not the hosted failure's cause.

## Lesson

Keep the reported path role separate from observed filesystem state and causal
attribution. Capture bounded facts at the shared copy boundary, preserve the
original error and cause, and leave unavailable facts and unproved causes
explicitly unknown. A passing diagnostic control must not clear an unexplained
native failure.

## Change

The planned-node evidence helper shares one copy boundary across session, patch
and run snapshots. It retains the original failure and records bounded before
and after observations through the existing diagnostic owner. FC-E004 preserves
real Git snapshot identity, error identity, privacy and failed-copy cleanup. Its
paired loss controls retain the same reported destination-parent role while
observing that parent either absent or still present. Both losses are injected
after a successful native copy; neither reproduces the native-copy failure or
establishes its cause. The original FC-E002 remains unresolved.

## Fixture Git isolation follow-through

The snapshot helper also drove a second repository with the caller's complete
Git environment. Inherited repository and index selectors could redirect its
`add` and `commit --amend` to a foreign repository. The helper now uses the existing `directoryGitEnvironment` owner and the working-copy owner's
per-call `gc.auto=0` policy. FC-E005 patches a real source snapshot
under selectors naming an owned foreign repository and requires the patch in
the snapshot's own commit, with the foreign HEAD, index, configuration and
sentinel unchanged. This is an independent fixture-isolation property. The
failed hosted run's selector values and background Git activity remain unknown;
the control does not reproduce its ENOENT.

The original-helper negative reached the native patch call but left the
snapshot commit unchanged and changed the owned foreign repository. With the
correction restored, all five foundation tests passed, including the same
isolation oracle. These scoped results verify this setup property and retain
the original FC-E002 cause as unknown. The first broader normal run timed out;
no passing normal result or merge readiness is claimed.
