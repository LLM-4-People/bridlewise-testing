# Gate identity tests

These deterministic tests exercise the canonical input document without invoking a provider or a hosted runner. They preserve the completed-verdict document layout and distinguish each declared input dimension.

## What each file does

- `key.test.ts` — checks canonical bytes and digest, changed target files and runner facts, and explicit refusal of missing or forged input documents.
