---
schema: bridlewise-tracker-item/v1
published: false
id: ISSUE-1158
type: Bug
title: Determine why the projector test loses the child process exit status
state: open
lane: floor
gh: issue-1158
opened: 2026-12-03
---

The memory test in `engine/test/forge/projector.test.ts` received `null` instead of exit status 0 on the push to `main` at `b0d0fd84` and on the checkout tested for pull request #892. Neither log identifies a signal or confirms that the child ran out of memory.

Pull request #1161 adds the exit status, signal and error code to the parent’s failure message alongside stderr. Pull request #1008 proposes broader observations of the process and its memory use. Use the next failure to investigate what ended the child and report the findings in #1158.
