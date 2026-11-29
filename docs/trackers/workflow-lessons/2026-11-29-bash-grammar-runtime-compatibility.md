---
id: L-2026-11-29-bash-grammar-runtime-compatibility
date: 2026-11-29
source: BASH-PARSER-COMPATIBILITY
kind: guard
status: acted
acted_in: [engine/src/intelligence/language-registry.ts, engine/src/intelligence/tree-sitter-backend.ts, engine/src/quality/languages/shared/tree-sitter-loader.ts, engine/test/intelligence/tree-sitter-absence-is-an-answer.test.ts, engine/test/intelligence/tree-sitter-js-extract.test.ts]
---
## Observation
A grammar can load successfully and still fail when a real compound shell condition reaches an unsupported WASM import. A runtime-only upgrade can also break an existing constructor API before parsing starts. Separate initialization owners conceal these failures behind order-dependent behavior or substitute token sets.

## Lesson
Qualify the installed runtime and declared grammar through every real consumer. Include the production-shaped script, malformed controls, concurrent initialization, corrected subsequent calls and resource failures; a successful small parse does not establish the whole contract.

## Change
The registry declares the canonical Bash supplier, the shared loader owns runtime and grammar work, and owned trees retain independent lifetimes. Existing intelligence tests exercise the real backend, quality and dedup paths, foreign working directories, cache recovery and causal cleanup failures. Explicit tree-sitter requests fail loudly when their capability is unavailable.
