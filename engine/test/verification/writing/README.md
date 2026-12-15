# Writing verification tests

These tests check the writing rules against authored source and confirm that
diagnostics identify the changed line. Each format keeps its literals,
external quotations and machine fields available to its own consumer.

## What each file does

- `code.test.ts` checks displayed strings, comments and preserved data in JavaScript and TypeScript.
- `css.test.ts` checks label styling, displayed content and source positions in CSS.
- `data.test.ts` checks which structured fields contain authored text and locates multiline values.
- `html.test.ts` checks visible HTML text and accessible names.
- `markdown.test.ts` checks text that crosses Markdown, HTML and front matter.
- `markup-samples.json` holds the literal parser inputs and expected text for character reference tests.
- `markup.test.ts` checks Markdown and the dispatch from document paths to source parsers.
- `other.test.ts` checks authored comments in maintained scripts and native source.
- `policy.test.ts` checks the shared rules, Git inputs and the diagnostic boundary.
- `svelte.test.ts` checks static text and dynamic expressions in Svelte components.
