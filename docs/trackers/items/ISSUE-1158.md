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

The memory-cap test in `engine/test/forge/projector.test.ts` expected the child process to exit with status 0. It received `null` on the protected b0d0fd84 push and on the checkout tested for pull request #892. The job logs do not identify a terminating signal or confirm an out-of-memory event. Pull request #1008 proposes additional observations. Capture how the child ended and use that evidence to investigate the cause in #1158.
