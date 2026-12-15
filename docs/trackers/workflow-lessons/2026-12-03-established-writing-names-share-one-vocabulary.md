---
id: L-2026-12-03-established-writing-names-share-one-vocabulary
date: 2026-12-03
source: Maintained Markdown and support labels
kind: tooling
status: acted
acted_in: [engine/src/shared/writing-config.ts, engine/test/forge/plan.test.ts]
---

## Observation

The shared writing policy rejected established names used in maintained copy,
including VS Code and the support abbreviation SLA. A shortened product name
can also be an ordinary word, so admitting it globally can hide real findings.

## Lesson

Record exact established spellings in the one configured vocabulary. Check them
through the real Markdown and visible-label adapters while retaining findings
for ordinary title case and incorrect spellings.

## Change

The shared configuration adds VS Code, SLA, IBM Plex Sans, IBM Plex Mono and
Chat Completions. GitHub Pages keeps its existing full product name; ordinary
uses of pages remain subject to sentence case. Existing OpenAI covers the full protocol name alongside
Chat Completions. Runtime labels, Markdown headings and embedded button labels
use the same matcher and configuration. The tests preserve ordinary title case
and wrong-spelling findings. This does not introduce general prose title-case
detection or infer arbitrary acronym spellings.
