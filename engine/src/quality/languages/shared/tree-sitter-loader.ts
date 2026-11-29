/**
 * Shared tree-sitter WASM loader (EXP368).
 *
 * ONE canonical owner for tree-sitter initialization, language-wasm loading,
 * and grammar caching. All tree-sitter-based language parsers consume this
 * loader; no per-language init logic is duplicated.
 *
 * Uses the WASM runtime and each language registry entry's grammar supplier.
 * WASM parsing does not load a native grammar addon.
 *
 * Grammars and runtime initialization are cached. Each parse releases its
 * temporary parser; its returned handle owns the tree until closed.
 */

import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { extractErrorMessage, HarnessError } from "../../../kernel/errors.ts";
import { bestEffort } from "../../../shared/best-effort.ts";
import { getLanguageByTreeSitterWasm } from "../../../intelligence/language-registry.ts";

const TS_REQUIRE_PATH = "web-tree-sitter";
const WASMS_REQUIRE_PATH = "tree-sitter-wasms/package.json";

/** Languages supported by tree-sitter in this pack. */
export type TreeSitterLanguageName =
  | "python"
  | "rust"
  | "go"
  | "java"
  | "c"
  | "cpp"
  | "javascript"
  | "typescript"
  | "bash";

interface ParserLike {
  setLanguage(language: unknown): void;
  parse(input: string): { rootNode: TreeNode; delete(): void } | null;
  delete(): void;
}

interface TreeNode {
  readonly type: string;
  readonly text: string;
  readonly hasError: boolean;
  readonly startPosition: { row: number; column: number };
  readonly endPosition: { row: number; column: number };
  readonly startIndex: number;
  readonly endIndex: number;
  readonly childCount: number;
  readonly parent: TreeNode | null;
  readonly children: readonly TreeNode[];
  readonly namedChildren: readonly TreeNode[];
  childForFieldName(name: string): TreeNode | null;
  childOfType(type: string): TreeNode | null;
  fieldNameForChild(child: TreeNode): string | null;
  walk(): unknown;
}

interface TreeSitterCtor {
  new (): ParserLike;
  init(options?: { locateFile?: (file: string) => string }): Promise<void>;
  /**
   * Optional on web-tree-sitter ≥ 0.25 (where `Language` is a separate
   * top-level export, not a static on `Parser`). The grammar loader uses
   * the module-level `languageCtor` instead. The constructor's static is
   * retained for runtimes that expose Language there.
   */
  Language?: { load(bytes: Uint8Array): Promise<unknown> };
}

let modulePromise: Promise<TreeSitterCtor> | null = null;
// web-tree-sitter ≥ 0.25 split `Language` into a separate top-level
// export (it is no longer a static on `Parser`). The loader resolves it at
// init time and stores it here so grammar loading doesn't depend on
// `ParserCtor.Language` (which is undefined on the new API).
let languageCtor: { load(bytes: Uint8Array): Promise<unknown> } | null = null;
const loadedLanguages = new Map<string, Promise<unknown>>();
let wasmDir: string | null = null;

function resolveWasmDir(): string {
  if (wasmDir) return wasmDir;
  const require = createRequire(import.meta.url);
  const wasmsPkg = require.resolve(WASMS_REQUIRE_PATH);
  wasmDir = join(dirname(wasmsPkg), "out");
  return wasmDir;
}

/** One grammar location for every parser consumer, from its language declaration. */
export function resolveTreeSitterWasm(wasmFile: string): string {
  const declared = getLanguageByTreeSitterWasm(wasmFile)?.treeSitterWasmModule;
  return declared === undefined
    ? join(resolveWasmDir(), wasmFile)
    : createRequire(import.meta.url).resolve(declared);
}

/**
 * R47: resolve the `web-tree-sitter` package directory robustly across
 * versions. Resolves the main entry (always exported via `.`) and walks up
 * to the first `package.json` — the package root. This avoids the version-
 * specific `exports` subpaths (`.wasm` on ≥ 0.25, `./package.json` on 0.22)
 * AND avoids swallowed try/catch fallback chains. If the package
 * is not installed, `require.resolve` throws a typed ESM error (genuine).
 */
function resolveWtsDir(require: NodeRequire): string {
  const mainPath = require.resolve(TS_REQUIRE_PATH);
  let dir = dirname(mainPath);
  while (dir !== dirname(dir)) {
    if (existsSync(join(dir, "package.json"))) return dir;
    dir = dirname(dir);
  }
  return dirname(mainPath);
}

/** Keep an underlying runtime or grammar error as the cause of its typed refusal. */
function treeSitterFailure(message: string, code: string, cause: unknown): HarnessError {
  if (cause instanceof HarnessError) return cause;
  const failure = new HarnessError(message + ": " + extractErrorMessage(cause), code);
  failure.cause = cause;
  return failure;
}

/** Initialize the shared runtime once for every parser consumer. */
export function initTreeSitterRuntime(): Promise<TreeSitterCtor> {
  if (modulePromise) return modulePromise;
  modulePromise = (async () => {
    const require = createRequire(import.meta.url);
    // Keep the ESM namespace stable: 0.22's init changes the CommonJS
    // module.exports object, so a later require after another consumer's
    // initialization no longer necessarily receives the Parser constructor.
    const mod = await import("web-tree-sitter");
    // R47: handle both web-tree-sitter API shapes:
    // - 0.22.x: the default export IS the Parser class (with static `init`
    // and static `Language`); `new`-able directly.
    // - ≥ 0.25: the default export is a NAMESPACE
    // exposing `Parser` and `Language` as separate top-level exports.
    // `Parser.init` is static, `Language.load` is static, and `Parser`
    // is `new`-able (only after `init`).
    const ns = (mod as unknown as { default?: unknown }).default ?? mod;
    const nsRecord = ns as Record<string, unknown>;
    const ParserCtor = (nsRecord.Parser as TreeSitterCtor | undefined) ?? (ns as TreeSitterCtor);
    if (typeof (ParserCtor as { init?: unknown }).init !== "function") {
      throw new HarnessError("web-tree-sitter: Parser.init is not available (unexpected API shape)", "tree_sitter_init_unavailable");
    }
    // R47: resolve the web-tree-sitter package directory robustly across
    // versions. web-tree-sitter's `exports` map varies by major version:
    // - ≥ 0.25: exposes `./web-tree-sitter.wasm` but NOT `./package.json`.
    // - 0.22.x: exposes `./package.json` but NOT the `.wasm` subpath.
    // - some builds: no `exports` field at all.
    // Resolve the exported main entry and walk to its package root.
    const wtsDir = resolveWtsDir(require);
    await ParserCtor.init({ locateFile: (file) => join(wtsDir, file) });
    // R47: resolve the Language class AFTER init. web-tree-sitter 0.22.x
    // attaches `Language` to the Parser class only once `init` completes;
    // ≥ 0.25 exposes `Language` as a top-level namespace export (available
    // before init). Checking post-init covers both shapes.
    const Language = (nsRecord.Language as { load(bytes: Uint8Array): Promise<unknown> } | undefined)
      ?? (ParserCtor.Language as { load(bytes: Uint8Array): Promise<unknown> } | undefined)
      ?? null;
    languageCtor = Language;
    return ParserCtor;
  })().catch((error: unknown) => {
    modulePromise = null;
    languageCtor = null;
    throw treeSitterFailure("tree-sitter runtime initialization failed", "tree_sitter_init_failed", error);
  });
  return modulePromise;
}

/** Load and cache a declared grammar file for all shared-loader consumers. */
export async function loadTreeSitterLanguage(wasmFile: string): Promise<unknown> {
  const cached = loadedLanguages.get(wasmFile);
  if (cached) return cached;
  const promise = (async () => {
    // R47: `getTreeSitter` resolves the language class into the module-level
    // `languageCtor` (web-tree-sitter ≥ 0.25 exposes `Language` as a separate
    // top-level export, not a static on `Parser`).
    const ParserCtor = await initTreeSitterRuntime();
    const lang = ParserCtor.Language ?? languageCtor;
    if (lang === null) {
      throw new HarnessError("web-tree-sitter: Language export unavailable (unexpected API shape)", "tree_sitter_language_unavailable");
    }
    const bytes = readFileSync(resolveTreeSitterWasm(wasmFile));
    return lang.load(bytes);
  })().catch((error: unknown) => {
    if (loadedLanguages.get(wasmFile) === promise) loadedLanguages.delete(wasmFile);
    throw treeSitterFailure("tree-sitter grammar could not be loaded", "tree_sitter_language_load_failed", error);
  });
  loadedLanguages.set(wasmFile, promise);
  return promise;
}

/** Load a quality-pack language by its existing short-name API. */
export async function loadLanguage(name: TreeSitterLanguageName): Promise<unknown> {
  return loadTreeSitterLanguage(`tree-sitter-${name}.wasm`);
}

type TreeSitterTreeHandle = Readonly<{
  root: TreeNode;
  /** Release this tree. Repeated cleanup is harmless. Nodes are invalid after cleanup. */
  done(): void;
}>;

/** Parse a grammar file with an owned tree, independent of other parses. */
export async function parseTreeSitterWasm(code: string, wasmFile: string): Promise<TreeSitterTreeHandle> {
  return parseLoadedTreeSitter(code, await loadTreeSitterLanguage(wasmFile));
}

async function parseLoadedTreeSitter(code: string, language: unknown): Promise<TreeSitterTreeHandle> {
  const ParserCtor = await initTreeSitterRuntime();
  let parser: ParserLike | null = null;
  let tree: { rootNode: TreeNode; delete(): void } | null = null;
  let failed = false;
  try {
    parser = new ParserCtor();
    parser.setLanguage(language);
    tree = parser.parse(code);
    if (tree === null) {
      throw treeSitterFailure("tree-sitter returned no parse tree", "tree_sitter_parse_failed", null);
    }
    const parsedTree = tree;
    let closed = false;
    return {
      root: parsedTree.rootNode,
      done() {
        if (closed) return;
        closed = true;
        try { parsedTree.delete(); }
        catch (error) { throw treeSitterFailure("tree-sitter tree cleanup failed", "tree_sitter_cleanup_failed", error); }
      },
    };
  } catch (error) {
    failed = true;
    if (tree !== null) { const abandoned = tree; bestEffort(() => abandoned.delete()); }
    throw treeSitterFailure("tree-sitter parse failed", "tree_sitter_parse_failed", error);
  } finally {
    if (parser !== null) {
      try { parser.delete(); }
      catch (error) {
        if (failed) bestEffort(() => { throw error; });
        else {
          if (tree !== null) { const abandoned = tree; bestEffort(() => abandoned.delete()); }
          throw treeSitterFailure("tree-sitter parser cleanup failed", "tree_sitter_cleanup_failed", error);
        }
      }
    }
  }
}

/**
 * Borrow a quality-pack root until the next call. Walk it sequentially;
 * consumers needing independent lifetimes use parseTreeSitterWasm handles.
 */
let previousTree: TreeSitterTreeHandle | null = null;

export async function parseWithTreeSitter(
  code: string,
  languageName: TreeSitterLanguageName,
): Promise<TreeNode> {
  const tree = await parseLoadedTreeSitter(code, await loadLanguage(languageName));
  // Delete the previous tree to free WASM memory (the caller is done with it).
  if (previousTree) {
    const tree = previousTree;
    bestEffort(() => tree.done());
    previousTree = null;
  }
  previousTree = tree;
  return tree.root;
}

/** Synchronous access to the raw tree-sitter Parser constructor.
 * Useful when a parser wants to batch-parse many files. */
export async function getTreeSitterParser(): Promise<TreeSitterCtor> {
  return initTreeSitterRuntime();
}

/** Read a wasm language file as bytes (for advanced callers). */
export function readLanguageWasm(name: TreeSitterLanguageName): Uint8Array {
  return readFileSync(resolveTreeSitterWasm(`tree-sitter-${name}.wasm`));
}

export type { TreeNode };
