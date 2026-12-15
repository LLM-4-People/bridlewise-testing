---
id: L-2026-12-03-retire-terminal-worktrees-with-preserved-history
date: 2026-12-03
source: native Git worktree and registered terminal-view reconciliation
kind: tooling
status: pending
route: terminal-worktree-retirement-776ecdd6bf1d
---

# Preserve native administration before proposing terminal-worktree retirement

## Observation

An apparently redundant worktree can still hold unique Git configuration comments,
identity settings, index recovery data and reflog messages. A final read followed
by removal does not exclude a concurrent native writer. The retirement proposal
therefore remains pending; none of the seventeen retained worktrees is removed.

## Lesson

This milestone adds `workspace snapshot <id> --label <label> --administration-only`
to the existing snapshot flow. It captures the observed bounded known linked-Git
administration files and original metadata into private immutable receipts, and
reads every stored blob back. Its output identifies local byte custody only,
reports a changed or unavailable later observation honestly, and never claims an
atomic or latest version. The ordinary tree snapshot remains unchanged.

## Change

The mode does not remove a worktree, update a reference or record, normalize
configuration, archive ignored directories, back up Git objects, or authorize
future cleanup. The worktree marker is observed for identity; its bytes are not
part of the retained file set. Common Git administration and worktree contents
remain in place. Materialized dependency/build data and unique operation evidence
still need their producer-specific disposition. Source review, qualification and
delivery of this contribution are pending; no cleanup or recovered-space result
is attributed to it.
