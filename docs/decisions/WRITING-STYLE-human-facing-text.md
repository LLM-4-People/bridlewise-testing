---
id: WRITING-STYLE
date: 2026-12-02
by: user
group: user-rules
status: in-force
implementation: standing
---
# Use sentence case in reader-facing text

Write headings, titles and labels in sentence case. Capitalize the start of a
sentence and keep the established spelling of names and abbreviations such as
GitHub Actions and CLI. Keep the same case when displaying labels. Avoid em
dashes in prose. Use a comma, parentheses or another sentence when appropriate.

Describe what someone can do or verify. Remove stock introductions such as
`it is important to note that`. An inventory should explain what a file
contains or does. Repeating its filename followed by `module` adds no detail.
The repository keeps its reviewed spellings and list of phrases in
[`engine/src/shared/writing-config.ts`](../../engine/src/shared/writing-config.ts).

The commit hook uses the local checker to read the complete staged file and
locate changes. The required generated-values job checks the proposed tree
with the base revision’s checker, vocabulary and installed parser versions.
The first rollout uses the reviewed proposal when the base predates the checker.

To inspect existing writing, run
`node engine/scripts/verification/writing-sources.ts --writing-audit HEAD`.
The report lists file paths, source lines and rule identifiers. Each ordinary
change is judged on its own introduced lines.

Keep code, command names, data keys, external quotations, native commit
subjects and recorded user text intact. Adjust the owning template when it
supplies the visible words. For live issue and pull request text, apply the
same rule when authoring messages. The source checker reads repository files.
