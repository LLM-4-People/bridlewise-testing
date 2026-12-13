---
id: L-2026-12-02-commit-tools-described-by-executor
date: 2026-12-02
source: Public contributor PR15 (amberflag48), original commit 656ba6985a73eb3e2a1495a17b577e7b5249eb8b
kind: guard
status: acted
acted_in: [docs/architecture.md, docs/security-and-limits.md, docs/faq.md]
---

## Observation

The named web chat `git_commit` blocker was described as a general inability to commit. A separate engine Git-tool implementation contains a commit handler, and shell commands follow their configured permissions and confinement.

## Lesson

Describe a tool's behavior at its actual executor boundary. Distinguish an implementation being present from that implementation being wired into a current runtime. Avoid turning one named tool's refusal into a guarantee about every execution route.

## Change

The three canonical documentation pages identify the named web chat blocker, the separate engine commit implementation, and the shell configuration boundary. This corrects documentation; it changes no runtime behavior or capability admission. The ordinary development PR credits the original public contribution.
