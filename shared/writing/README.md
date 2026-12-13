# Writing rules

The source verifier checks authored text with this module. Publishers can pass
a title or Markdown body to
`lintAuthoredText`.

## What each file does

- `policy.ts` locates writing problems in visible text and reports their source lines.
- `style.json` lists accepted spellings and phrases that trigger a finding.

The [writing decision](../../docs/decisions/WRITING-STYLE-human-facing-text.md)
explains how to check a staged change and audit a Git tree.
