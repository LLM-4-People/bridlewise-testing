# Editor

The model calls `edit(path, oldString, newString)` to change a file in its write set. For a partial edit, supply enough old text to identify the passage. The [tool handler](edit-tools.ts) resolves that text to a UTF-8 byte range and hashes the entire file it read. The [transactional editor](transactional-editor.ts) checks that hash against the current contents and refuses the edit if they differ.

Use `<all>` as the old string to replace a whole file. An empty old string creates a file at a missing path. The tool refuses an empty old string on an existing file. If an exact match occurs more than once, include surrounding text to identify the intended occurrence.

## What each file does

- `edit-feedback.ts` builds structured failure reports with the path, error type and retry guidance. Syntax failures include parser diagnostics.
- `edit-operations.ts` computes the new content and its expected hash for whole-file replacements, unified patches, insertions, deletions and range replacements.
- `edit-resolve.ts` locates the old text and returns byte offsets. It tries an exact match first. With recovery enabled, it then tries whitespace normalization, escape repair and fuzzy matching.
- `edit-tools.ts` defines the model-facing tool, handles creation and whole-file replacement, and sends resolved edits to the transactional editor.
- `monotone-complexity-guard-config.ts` provides defaults and validates overrides for the duplicate detector’s similarity threshold, minimum body size and minimum token count.
- `monotone-complexity-guard.ts` compares a proposed function body with other sources. It rejects a duplicate when the edited function’s estimated complexity stays the same or decreases.
- `syntax-validator.ts` selects a parser by file extension and returns syntax diagnostics. Its registry lets callers supply validators for additional extensions.
- `transactional-editor.ts` checks the write set and file hash, validates syntax when enabled, then writes atomically and verifies the result. If the written content has an unexpected hash, it attempts to restore the previous content and reports whether that succeeded.

## Where it lives

The implementation lives in `engine/src/editor/`. The [editor tests](../../test/editor/) exercise matching, edit operations, refusals and rollback.
