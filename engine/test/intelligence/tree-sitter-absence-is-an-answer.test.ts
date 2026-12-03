/**
 * "IS THE WASM THERE?" IS A QUESTION, NEVER A FAILURE
 * (`src/intelligence/tree-sitter-backend.ts`).
 *
 * wf1b-correctness §1f: the backend probed each candidate wasm directory,
 * and each language's wasm, as a failed best-effort operation when absent.
 * In the repository-map extract workers — processes whose debug system is
 * unconfigured — every such "failure" printed the terminal fallback line:
 * 156 "[debug] diagnostic unavailable" lines per project registration. Driven
 * in a child process with an unconfigured debug system, started from a
 * folder where most candidates are absent, with real languages and one that
 * has no wasm: the backend initializes and stderr is silent. (Only a few real
 * languages: web-tree-sitter 0.22 refuses a 21st grammar in one process —
 * a separate, recorded finding.)
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

import { createTempDir } from "../support/temp-dir.ts";

const BACKEND = pathToFileURL(join(import.meta.dirname, "..", "..", "src", "intelligence", "tree-sitter-backend.ts")).href;

test("an unconfigured process initializes the tree-sitter backend with every candidate and language probed, and prints nothing", () => {
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", [
    `const { initTreeSitterBackend } = await import(${JSON.stringify(BACKEND)});`,
    `const { isLanguageReady } = await import(${JSON.stringify(BACKEND)});`,
    "await initTreeSitterBackend(['javascript', 'python', 'no-such-language']);",
    "process.stdout.write(JSON.stringify([isLanguageReady('javascript'), isLanguageReady('python'), isLanguageReady('no-such-language')]));",
  ].join("\n")], { cwd: createTempDir("tree-sitter-absence-"), encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), [true, true, false], "the real languages must load, the unknown one must not");
  assert.doesNotMatch(child.stderr, /diagnostic unavailable/u, "an absent candidate or wasm was reported as a failure");
});

test("a foreign cwd cannot substitute its own aggregate grammar for the declared packages", () => {
  const cwd = createTempDir("tree-sitter-shadow-");
  const shadow = join(cwd, "node_modules", "tree-sitter-wasms", "out");
  mkdirSync(shadow, { recursive: true });
  for (const language of ["javascript", "python", "bash"]) {
    writeFileSync(join(shadow, `tree-sitter-${language}.wasm`), "not a WebAssembly module");
  }
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", [
    `const { initTreeSitterBackend, isLanguageReady, parseSync } = await import(${JSON.stringify(BACKEND)});`,
    "await initTreeSitterBackend(['javascript', 'python', 'bash']);",
    "const parsed = parseSync('bash', 'echo package-owned\\n');",
    "try { process.stdout.write(JSON.stringify({ready: ['javascript', 'python', 'bash'].map(isLanguageReady), hasError: parsed.root.hasError})); } finally { parsed.done(); }",
  ].join("\n")], { cwd, encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  assert.deepEqual(JSON.parse(child.stdout), { ready: [true, true, true], hasError: false });
  assert.equal(child.stderr, "", "untrusted cwd grammar bytes must never be loaded");
});


const LOADER = new URL("../../src/quality/languages/shared/tree-sitter-loader.ts", import.meta.url).href;
const NORMALIZER = new URL("../../src/shared/dedup-compression/dynamic-keywords.ts", import.meta.url).href;
const CONFIG = new URL("../../src/shared/dedup-compression/config.ts", import.meta.url).href;
const RUNTIME = pathToFileURL(createRequire(import.meta.url).resolve("web-tree-sitter")).href;
const ERRORS = new URL("../../src/kernel/errors.ts", import.meta.url).href;

/** Each initialization/fault scenario starts with real, uncached vendor state. */
function parserChild(lines: readonly string[]): unknown {
  const program = [
    'import assert from "node:assert/strict";',
    "const web = await import(" + JSON.stringify(RUNTIME) + ");",
    "const Parser = web.default;",
    "const { HarnessError, InputError } = await import(" + JSON.stringify(ERRORS) + ");",
    "const loader = await import(" + JSON.stringify(LOADER) + ");",
    "const backend = await import(" + JSON.stringify(BACKEND) + ");",
    "const normalizer = await import(" + JSON.stringify(NORMALIZER) + ");",
    ...lines,
  ].join("\n");
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", program], {
    cwd: createTempDir("tree-sitter-contract-"), encoding: "utf8",
  });
  assert.equal(child.status, 0, child.stderr + "\n" + child.stdout);
  return JSON.parse(child.stdout);
}

test("all consumer initialization orders and concurrent starts share runtime and grammar work", () => {
  const consumers = ["backend", "quality", "dedup"];
  const orders = consumers.flatMap((first) => consumers.filter((next) => next !== first).map((second) => [first, second, ...consumers.filter((last) => last !== first && last !== second)]));
  for (const order of [...orders, null]) {
    assert.deepEqual(parserChild([
      "let initializations = 0; let grammarLoads = 0;",
      "const originalInit = Parser.init;",
      "Parser.init = async function (...args) { initializations++; await originalInit.apply(this, args); const Language = Parser.Language; const load = Language.load; Language.load = function (...values) { grammarLoads++; return load.apply(this, values); }; };",
      "const source = 'if [[ \"$status\" != completed || \"$result\" != failure && \"$result\" != success ]]; then\\n  echo complete\\nfi\\n';",
      "const actions = {",
      "  backend: async () => { await backend.initTreeSitterForExtract(['bash']); const tree = backend.parseSync('bash', source); try { assert.equal(tree.root.hasError, false); assert.equal(tree.root.text, source); } finally { tree.done(); } },",
      "  quality: async () => { const root = await loader.parseWithTreeSitter(source, 'bash'); assert.equal(root.hasError, false); assert.equal(root.text, source); },",
      "  dedup: async () => { const result = await normalizer.normalizeTreeSitter(source, 'tree-sitter-bash.wasm'); assert.equal(result.parseError, null); assert.ok(result.tokens.has('if_statement')); },",
      "};",
      "const order = " + JSON.stringify(order) + ";",
      "if (order === null) await Promise.all(Object.values(actions).map(action => action())); else for (const name of order) await actions[name]();",
      "assert.equal(initializations, 1); assert.equal(grammarLoads, 1);",
      "console.log(JSON.stringify({ initializations, grammarLoads }));",
    ]), { initializations: 1, grammarLoads: 1 });
  }
});

test("concurrent backend startup creates one shared parser", () => {
  assert.deepEqual(parserChild([
    "let constructions = 0;",
    "class CountingParser extends Parser { constructor(...args) { super(...args); constructions++; } }",
    "Parser.Parser = CountingParser;",
    "await Promise.all([backend.initTreeSitterBackend([]), backend.initTreeSitterBackend([])]);",
    "assert.equal(constructions, 1);",
    "await backend.initTreeSitterForExtract(['bash']);",
    "const source = \"if [[ state == ready ]]; then\\n  echo ready\\nfi\\n\";",
    "const parsed = backend.parseSync('bash', source);",
    "try { assert.equal(parsed.root.text, source); assert.equal(parsed.root.hasError, false); } finally { parsed.done(); }",
    "assert.equal(constructions, 1);",
    "console.log(JSON.stringify({ constructions, usable: true }));",
  ]), { constructions: 1, usable: true });
});

test("failed shared initialization and grammar loads allow a later corrected explicit call", () => {
  assert.deepEqual(parserChild([
    "let runtimeAttempts = 0; const originalInit = Parser.init; const runtimeCause = new TypeError('runtime fault');",
    "Parser.init = async function (...args) { runtimeAttempts++; if (runtimeAttempts === 1) throw runtimeCause; return originalInit.apply(this, args); };",
    "const runtimeResults = await Promise.allSettled([loader.initTreeSitterRuntime(), loader.initTreeSitterRuntime()]);",
    "assert.equal(runtimeAttempts, 1); for (const result of runtimeResults) { assert.equal(result.status, 'rejected'); assert.ok(result.reason instanceof HarnessError); assert.equal(result.reason.code, 'tree_sitter_init_failed'); assert.equal(result.reason.cause, runtimeCause); }",
    "await loader.initTreeSitterRuntime(); assert.equal(runtimeAttempts, 2);",
    "const Language = Parser.Language; const originalLoad = Language.load; let grammarAttempts = 0; const grammarCause = new TypeError('grammar fault');",
    "Language.load = async function (...args) { grammarAttempts++; if (grammarAttempts === 1) throw grammarCause; return originalLoad.apply(this, args); };",
    "const grammarResults = await Promise.allSettled([loader.loadTreeSitterLanguage('tree-sitter-python.wasm'), loader.loadTreeSitterLanguage('tree-sitter-python.wasm')]);",
    "assert.equal(grammarAttempts, 1); for (const result of grammarResults) { assert.equal(result.status, 'rejected'); assert.ok(result.reason instanceof HarnessError); assert.equal(result.reason.code, 'tree_sitter_language_load_failed'); assert.equal(result.reason.cause, grammarCause); }",
    "const recovered = await loader.parseTreeSitterWasm('def recovered():\\n    return 1\\n', 'tree-sitter-python.wasm'); try { assert.equal(recovered.root.hasError, false); } finally { recovered.done(); }",
    "assert.equal(grammarAttempts, 2); assert.equal(runtimeAttempts, 2);",
    "console.log(JSON.stringify({ runtimeAttempts, grammarAttempts }));",
  ]), { runtimeAttempts: 2, grammarAttempts: 2 });
});

test("null, native and root getter failures close allocated resources and retain the primary cause", () => {
  assert.deepEqual(parserChild([
    // Vendor initialization makes its base prototype methods read-only. A
    // real subclass supplied through the supported constructor boundary can
    // inject faults while still allocating and closing genuine WASM trees.
    "let state;",
    "class FaultParser extends Parser {",
    "  constructor() { if (state?.fault === 'construct') throw state.primary; super(); }",
    "  setLanguage(...args) { if (state.fault === 'set-language') throw state.primary; return super.setLanguage(...args); }",
    "  parse(...args) { if (state.fault === 'null') return null; if (state.fault === 'parse') throw state.primary; const tree = super.parse(...args); if (state.fault === 'root-getter') { const remove = tree.delete; tree.delete = function () { state.treeDeletes++; remove.call(this); throw state.secondary; }; Object.defineProperty(tree, 'rootNode', { configurable: true, get() { throw state.primary; } }); } return tree; }",
    "  delete() { state.parserDeletes++; super.delete(); if (state.throwCleanup) throw state.secondary; }",
    "}",
    "Parser.Parser = FaultParser; await loader.initTreeSitterRuntime();",
    "const outcomes = [];",
    "for (const fault of ['construct', 'null', 'set-language', 'parse', 'root-getter']) {",
    "  state = { fault, parserDeletes: 0, treeDeletes: 0, primary: new TypeError('primary ' + fault), secondary: new TypeError('secondary cleanup'), throwCleanup: true };",
    "  await assert.rejects(loader.parseTreeSitterWasm('echo stable\\n', 'tree-sitter-bash.wasm'), error => { assert.ok(error instanceof HarnessError); assert.equal(error.code, 'tree_sitter_parse_failed'); assert.equal(error.cause, fault === 'null' ? null : state.primary); return true; });",
    "  assert.equal(state.parserDeletes, fault === 'construct' ? 0 : 1); assert.equal(state.treeDeletes, fault === 'root-getter' ? 1 : 0); outcomes.push({ fault, parserDeletes: state.parserDeletes, treeDeletes: state.treeDeletes });",
    "}",
    "state = { fault: 'none', parserDeletes: 0, treeDeletes: 0, throwCleanup: false };",
    "const clean = await loader.parseTreeSitterWasm('echo recovered\\n', 'tree-sitter-bash.wasm'); try { assert.equal(clean.root.hasError, false); } finally { clean.done(); }",
    "assert.equal(state.parserDeletes, 1);",
    "console.log(JSON.stringify(outcomes));",
  ]), [
    { fault: "construct", parserDeletes: 0, treeDeletes: 0 },
    { fault: "null", parserDeletes: 1, treeDeletes: 0 },
    { fault: "set-language", parserDeletes: 1, treeDeletes: 0 },
    { fault: "parse", parserDeletes: 1, treeDeletes: 0 },
    { fault: "root-getter", parserDeletes: 1, treeDeletes: 1 },
  ]);
});

test("configured aggregate grammars outside the symbol registry work and explicit missing capability refuses", () => {
  assert.deepEqual(parserChild([
    "const { DEFAULT_DEDUP_COMPRESSION_CONFIG } = await import(" + JSON.stringify(CONFIG) + ");",
    "const configured = { ...DEFAULT_DEDUP_COMPRESSION_CONFIG, keywordStrategy: 'tree-sitter', treeSitterLanguages: { '.ts': 'tree-sitter-json.wasm' } };",
    "const result = await normalizer.normalizeBlockAsync('{\"answer\":42}', configured); assert.equal(result.parseError, null); assert.equal(result.strategy, 'tree-sitter'); assert.ok(result.tokens.has('object')); assert.ok(result.tokens.has('pair'));",
    "const missing = { ...configured, treeSitterLanguages: {} };",
    "await assert.rejects(normalizer.normalizeBlockAsync('plain text', missing), error => { assert.ok(error instanceof InputError); assert.equal(error.code, 'tree_sitter_grammar_missing'); return true; });",
    "assert.throws(() => normalizer.normalizeBlock('plain text', configured), error => { assert.ok(error instanceof InputError); assert.equal(error.code, 'tree_sitter_async_required'); return true; });",
    "await assert.rejects(normalizer.normalizeTreeSitter('echo x', 'missing-parser-contract.wasm'), error => { assert.ok(error instanceof HarnessError); assert.equal(error.code, 'tree_sitter_language_load_failed'); assert.ok(error.cause instanceof Error); assert.equal(error.cause.code, 'ENOENT'); return true; });",
    "console.log(JSON.stringify({ configuredGrammar: true, missingRefused: true, synchronousRefused: true }));",
  ]), { configuredGrammar: true, missingRefused: true, synchronousRefused: true });
});

test("synchronous auto preserves configured non-Babel normalization while explicit tree-sitter refuses", () => {
  assert.deepEqual(parserChild([
    "const { DEFAULT_DEDUP_COMPRESSION_CONFIG } = await import(" + JSON.stringify(CONFIG) + ");",
    "const cfg = { ...DEFAULT_DEDUP_COMPRESSION_CONFIG, keywordStrategy: 'auto', treeSitterLanguages: { '.py': 'tree-sitter-python.wasm' } };",
    "const source = 'def auto_mode():\\n    return 42\\n';",
    "assert.equal(normalizer.chooseStrategy(source, cfg), 'tree-sitter');",
    "const result = normalizer.normalizeBlock(source, cfg); assert.equal(result.strategy, 'tree-sitter'); assert.equal(result.parseError, null); assert.deepEqual([...result.tokens].sort(), ['NUM', 'auto_mode', 'def', 'return']);",
    "assert.throws(() => normalizer.normalizeBlock(source, { ...cfg, keywordStrategy: 'tree-sitter' }), error => { assert.ok(error instanceof InputError); assert.equal(error.code, 'tree_sitter_async_required'); return true; });",
    "console.log(JSON.stringify({ autoCompatibility: true, explicitRefused: true }));",
  ]), { autoCompatibility: true, explicitRefused: true });
});
