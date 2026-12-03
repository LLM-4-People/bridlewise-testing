/**
 * Tree-sitter WASM backend — async-init, sync-parse.
 *
 * Reuses the EXP402 proven pattern (`experiments/exp402-search-coverage/
 * scripts/exp369/tree-sitter-collector.mjs`): one `Parser` instance, cached
 * `Language` objects (WASM compile is the expensive part), and sync
 * `parse` after a single `await initTreeSitterBackend([...])`.
 *
 * Why a separate backend module (not inlined in the extractor): the
 * editor's syntax validator ALSO needs tree-sitter parsing for
 * multi-language syntax checks. ONE backend serves both consumers
 * (DRY: single WASM-cache + single init lifecycle).
 *
 * Grammar suppliers and runtime initialization come from the shared loader.
 * Every consumer uses the registered grammar package at this installation;
 * resolving a grammar never searches another checkout.
 *
 * Memory: each loaded grammar costs ~1-3 MB of WASM/heap. Loading all
 * 21 tree-sitter languages in one process is fine (~50-75 MB RSS total
 * — measured). Loading 23+ in a tight loop can OOM on constrained
 * shells; consumers should load only the languages they need via
 * `initTreeSitterBackend(["python","rust","go"])`.
 */

import { existsSync } from "node:fs";
import { extractErrorMessage, HarnessError, InputError } from "../kernel/errors.ts";
import { bestEffortAsync } from "../shared/best-effort.ts";
import { getTreeSitterLanguages, LANGUAGE_SPECS as LANGUAGE_SPECS_INTERNAL } from "./language-registry.ts";
import { initTreeSitterRuntime, loadTreeSitterLanguage, resolveTreeSitterWasm } from "../quality/languages/shared/tree-sitter-loader.ts";

/** Typed blocker when a tree-sitter grammar is reachable but not loaded. */
export const TREE_SITTER_LANGUAGE_NOT_INITIALIZED = "tree_sitter_language_not_initialized";
// The backend-level blocker code is internal to this module (every consumer
// that needs it reaches it through this module's own errors), so it stays
// module-private rather than a dead cross-file export.
const TREE_SITTER_BACKEND_NOT_INITIALIZED = "tree_sitter_backend_not_initialized";
// The parse-failure code is the stable refusal identity (it appears on
// `error.code` and in persisted farm results); no other production module
// re-spells it — callers use `isTreeSitterParseError` below.
const TREE_SITTER_PARSE_FAILED = "tree_sitter_parse_failed";

/**
 * A loaded grammar failed to parse a source. This is a REFUSAL, not an empty
 * result: the file was not measured, so a caller must not record zero
 * symbols for it. `cause` carries the backend error (a WASM trap, a grammar
 * rejected by `setLanguage`, or a missing tree) so the failure stays
 * diagnosable.
 */
export class TreeSitterParseError extends HarnessError {
  override readonly cause: unknown;

  constructor(
    message: string,
    safeDetails: Readonly<Record<string, string | number | boolean>>,
    cause: unknown,
  ) {
    super(message, TREE_SITTER_PARSE_FAILED, false, safeDetails);
    this.cause = cause;
  }
}

/** True when the error is the typed parse refusal (never a zero-symbol map). */
export function isTreeSitterParseError(error: unknown): boolean {
  return error instanceof HarnessError && error.code === TREE_SITTER_PARSE_FAILED;
}

export type TreeSitterNode = Readonly<{
  type: string;
  startIndex: number;
  endIndex: number;
  startPosition: Readonly<{ row: number; column: number }>;
  hasError: boolean;
  isMissing: boolean;
  children: readonly TreeSitterNode[];
  namedChildren: readonly TreeSitterNode[];
  descendantsOfType(types: readonly string[]): readonly TreeSitterNode[];
  childForFieldName(name: string): TreeSitterNode | null;
  text: string;
  parent: TreeSitterNode | null;
}>;

/** Handle returned by `parseSync`: the root node plus a `done` closer. */
export type TreeSitterParseHandle = Readonly<{
  root: TreeSitterNode;
  /** Free the WASM tree. MUST be called exactly once after the walk. */
  done(): void;
}>;

type ParserCtor = { new (): ParserInstance };
type ParserInstance = {
  setLanguage(language: LanguageInstance | null): void;
  parse(source: string): TreeRoot | null;
};
type TreeRoot = {
  rootNode: TreeSitterNode;
  delete(): void;
};
type LanguageInstance = { types: readonly string[]; fields: readonly (string | null)[] };

let _parserCtor: ParserCtor | null = null;
let _parser: ParserInstance | null = null;
const _languages = new Map<string, LanguageInstance>();
const _initInflight = new Map<string, Promise<void>>();
const _initDone = new Set<string>();

async function ensureParserCtor(): Promise<ParserCtor> {
  if (_parserCtor !== null) return _parserCtor;
  _parserCtor = await initTreeSitterRuntime() as unknown as ParserCtor;
  return _parserCtor;
}

async function ensureLanguage(languageId: string, wasmFile: string): Promise<LanguageInstance> {
  const cached = _languages.get(languageId);
  if (cached !== undefined) return cached;
  const language = await loadTreeSitterLanguage(wasmFile) as LanguageInstance;
  _languages.set(languageId, language);
  return language;
}

/**
 * Preload one or more tree-sitter languages. MUST be awaited before any
 * sync `parseSync` call for those languages. Idempotent per language.
 */
export async function initTreeSitterBackend(languageIds: readonly string[]): Promise<void> {
  for (const id of languageIds) {
    if (_initDone.has(id) && _languages.has(id)) continue;
    const inflight = _initInflight.get(id);
    if (inflight !== undefined) {
      await inflight;
      continue;
    }
    const spec = LANGUAGE_WASM_BY_ID.get(id);
    if (spec === undefined) continue;
    // A language whose wasm is not shipped is simply not available (an
    // answer); only a PRESENT wasm that fails to load is a failure.
    if (!existsSync(resolveTreeSitterWasm(spec))) continue;
    const pending = (async () => {
      await bestEffortAsync(async () => {
        await ensureLanguage(id, spec);
        _initDone.add(id);
      });
    })();
    _initInflight.set(id, pending);
    try {
      await pending;
    } finally {
      _initInflight.delete(id);
    }
  }
  if (_parser === null) {
    const ctor = await ensureParserCtor();
    if (_parser === null) _parser = new ctor();
  }
}

/** True if a language's grammar is loaded and ready for sync parsing. */
export function isLanguageReady(languageId: string): boolean {
  return _languages.has(languageId);
}

export function isTreeSitterUnreadyError(error: unknown): boolean {
  return error instanceof HarnessError && (
    error.code === TREE_SITTER_LANGUAGE_NOT_INITIALIZED ||
    error.code === TREE_SITTER_BACKEND_NOT_INITIALIZED
  );
}

/**
 * Fail-closed: every requested tree-sitter language must already be loaded.
 * `generateRepositoryMap` is sync and cannot await init; this is the door
 * so an unready grammar cannot become a skipped module / empty map.
 *
 * Rung 4 (runtime choke). Rung 1 is the native engine (lab §5 — no async
 * init). Rung 3 is in-process entries awaiting `initTreeSitterForExtract`
 * at module load. This assertion is why the sync map cannot swallow unready.
 */
export function assertTreeSitterLanguagesReady(languageIds: readonly string[]): void {
  const treeSitterIds = new Set<string>(getTreeSitterLanguages().map((spec) => spec.id));
  const missing = [...new Set(languageIds)].filter(
    (id) => treeSitterIds.has(id) && !isLanguageReady(id),
  );
  if (missing.length === 0) return;
  throw new InputError(
    `tree-sitter language(s) not loaded: ${missing.join(", ")}. Call await initTreeSitterForExtract() first.`,
    TREE_SITTER_LANGUAGE_NOT_INITIALIZED,
  );
}

/**
 * Extract/parse process-spawn init. Loads the requested tree-sitter
 * grammars (all registered ones when omitted) and then fail-closes if
 * any requested grammar is still unready. `initTreeSitterBackend` is
 * best-effort per language; this owner is the one that refuses a silent
 * empty success.
 *
 * Do not top-level-await this from `farm-child.ts` / `symbol-extractor.ts`:
 * the child's `process.on("message")` listener must register before WASM
 * load so the parent `init` IPC is not lost.
 */
export async function initTreeSitterForExtract(languageIds?: readonly string[]): Promise<void> {
  const registered = new Set<string>(getTreeSitterLanguages().map((spec) => spec.id));
  const requested = languageIds !== undefined && languageIds.length > 0
    ? languageIds.filter((id) => registered.has(id))
    : [...registered];
  await initTreeSitterBackend(requested);
  assertTreeSitterLanguagesReady(requested);
}

/** Sync parse — requires `await initTreeSitterBackend([languageId])` first.
 *
 * A parser failure THROWS a typed {@link TreeSitterParseError}; it never
 * returns `null`/an empty tree. Callers that want a soft result must catch
 * and decide explicitly — the backend does not turn "not measured" into a
 * value that reads like "measured zero".
 */
export function parseSync(languageId: string, source: string): TreeSitterParseHandle {
  const language = _languages.get(languageId);
  if (language === undefined) {
    throw new InputError(
      `tree-sitter language '${languageId}' not loaded. Call await initTreeSitterForExtract(['${languageId}']) first.`,
      TREE_SITTER_LANGUAGE_NOT_INITIALIZED,
    );
  }
  if (_parser === null) {
    // Rebuild a fresh parser if a previous WASM trap nulled it. The
    // constructor is synchronous once `_parserCtor` is loaded.
    if (_parserCtor === null) {
      throw new InputError(
        "tree-sitter backend not initialized. Call await initTreeSitterForExtract() first.",
        TREE_SITTER_BACKEND_NOT_INITIALIZED,
      );
    }
    _parser = new _parserCtor();
  }
  let tree: TreeRoot | null;
  try {
    // `setLanguage` is inside the guard too: a grammar this runtime cannot
    // accept fails HERE (the observed `_ is not a function`/incompatible
    // Language throw), not only in `parse`.
    _parser.setLanguage(language);
    tree = _parser.parse(source);
  } catch (error) {
    // A WASM trap (memory access out of bounds / stack overflow) corrupts
    // the shared parser instance: every subsequent parse would also fail.
    // Null it so the next call rebuilds from the cached constructor.
    _parser = null;
    throw new TreeSitterParseError(
      `tree-sitter parse failed for language '${languageId}': ${extractErrorMessage(error)}`,
      { language: languageId },
      error,
    );
  }
  if (tree === null) {
    throw new TreeSitterParseError(
      `tree-sitter parse failed for language '${languageId}': the backend returned no parse tree`,
      { language: languageId },
      null,
    );
  }
  const root = tree.rootNode;
  // Return a handle that keeps the tree alive until the caller is done
  // walking. The node is only valid while the tree is alive; freeing
  // before the walk would be a use-after-free ("memory access out of
  // bounds"). The caller MUST call `done` after walking to bound WASM
  // memory (200-file runs OOM the V8 heap otherwise).
  return { root, done: () => tree?.delete() };
}

const LANGUAGE_WASM_BY_ID: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>();
  for (const spec of LANGUAGE_SPECS_INTERNAL) {
    if (spec.treeSitterWasm !== null) map.set(spec.id, spec.treeSitterWasm);
  }
  return map;
})();
