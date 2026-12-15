---
id: L-2026-11-12-checkout-file-modes-come-from-policy
date: 2026-11-12
source: PR 780 local qualification and a contained real-Git worktree reproduction
kind: guard
status: pending
route: TEST-10X
---

## Observation

Git records whether a file is executable, while the creator's umask controls
the remaining checkout permission bits. Creating a worktree under umask 077
left tracked source owner-only. The shared checkout settler repaired the
configuration document but left source unreadable to the group. Git's
shared-repository setting did not repair the working-tree source in the
recorded control.

## Lesson

Establish the file-mode contract at the common point after checkout creation
and tree moves. Derive the population from the shared index reader and modes
from their existing policy owners. Settle through the shared descriptor mode
owner only when a mode differs, preserving bytes, inodes and settled ctimes.
Use the Git index to select tracked regular files. Leave untracked and ignored
private files in place.

## Change awaiting qualification

The checkout settler applies the existing file-mode policy to tracked regular
files. Public executables keep the executable mode recorded by Git. Private
files keep their policy mode even when Git records them as executable. The
configuration loader retains its own exact permission requirement.

For tracked source, the mode operation opens directories without following
links. It holds the immediate parent and file while checking write authority. Missing tracked files stay missing. Repeating the
operation preserves the timestamps of files already at their intended mode.

PR #1100 provided another instance. Its first complete guard run found 2,431
tracked engine files missing group-read permission. A paired checkout using
the same Git commit reproduced the difference between creator masks 0077 and
0002. The ordinary configuration setup retained mode 0600 under both masks.
