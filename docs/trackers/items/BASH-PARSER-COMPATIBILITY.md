---
schema: bridlewise-tracker-item/v1
published: false
id: BASH-PARSER-COMPATIBILITY
type: Task
title: Qualify the canonical Bash grammar across parser consumers
state: open
lane: floor
opened: 2026-11-29
---

A compound Bash condition in a data-only workflow reporter reaches an unsupported import in the aggregate grammar. Loading the grammar or parsing a short command succeeds, so those checks alone miss the failure.

The language registry now declares the canonical Bash WASM supplier. Runtime initialization and grammar caching share one owner; the synchronous intelligence backend, quality parsers and dedup normalization retain their existing lifetime contracts. Failed loads can be attempted again by a later explicit caller, allocated trees are closed on failures, and explicit tree-sitter requests cannot return frequency-derived tokens as a successful parse. Existing public parser and byte-reading APIs remain available.

Validation is pending the frozen actual candidate, full-script and malformed controls, the existing parser and public suites, required workspace gates and fresh independent review. Raw receipts remain in private evidence storage. Integration uses the ordinary reviewed pull-request path to main.
