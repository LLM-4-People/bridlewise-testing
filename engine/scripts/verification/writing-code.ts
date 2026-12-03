import { canonicalJson } from "../../src/kernel/integrity.ts";
import { parse } from "@babel/parser";

import { escapeHtml } from "../../../shared/markup.ts";
import { WRITING_MARKUP, writingMarkupFlow, isExternalWritingQuote, type WritingSpan } from "../../../shared/writing/policy.ts";
import { InputError } from "../../src/kernel/errors.ts";
import {
  astChildren,
  astNode,
  astNodeArray,
  bindingNames,
  babelParserPluginsForSourcePath,
  walkAst,
  type AstNode,
} from "../../src/quality-packs/prevention/ast-helpers.ts";

export type ParseResult = ReturnType<typeof parse>;
const escapedAmpersand = escapeHtml("&");

/** Keep the syntax judge and extraction on the same strict Babel parse. */
export function parseWritingCode(path: string, source: string): ParseResult {
  return parse(source, {
    sourceType: "unambiguous",
    plugins: [...babelParserPluginsForSourcePath(path)],
    errorRecovery: false,
  });
}

const FIXTURE_CALLS = new Set(["test", "it", "describe", "suite", "expect", "assert"]);
const TRANSLATION_CALLS = new Set(["t", "translate", "defineMessages"]);
const ERROR_CONSTRUCTORS = /^(?:Error|TypeError|RangeError|SyntaxError|ReferenceError|URIError|EvalError|[A-Z]\w*Error)$/u;
const DIRECTIVE = /^(?:[@#!]|(?:eslint|tslint|prettier|istanbul|c8|v8|noinspection|sourceMappingURL|sourceURL|region|endregion)\b)/u;
const CODE_LINE = /^(?:import\s|export\s|(?:const|let|var|return|throw|function|class|interface|type)\b|[{}[\]]|(?:\$|>>>|npm |npx |node |git )|\w+\s*(?:\(|=)|[a-z]\w*(?:_\w+|[A-Z]\w*)\s*:)/u;

function name(node: AstNode | undefined): string | undefined {
  if (node?.type === "Identifier" || node?.type === "JSXIdentifier") return String(node.name);
  if (node?.type === "JSXNamespacedName") {
    const namespace = name(astNode(node.namespace));
    const local = name(astNode(node.name));
    return namespace && local ? `${namespace}:${local}` : undefined;
  }
  if (node?.type === "MemberExpression" || node?.type === "OptionalMemberExpression" || node?.type === "JSXMemberExpression") {
    const object = name(astNode(node.object));
    const property = node.computed === true ? undefined : name(astNode(node.property));
    return object && property ? `${object}.${property}` : undefined;
  }
  return undefined;
}

function callName(node: AstNode): string | undefined {
  return name(astNode(node.callee));
}

type LiteralPart = Readonly<{ node: AstNode; sentenceStart?: true }>;

function staticString(node: AstNode | undefined): string | undefined {
  while (node && ["JSXExpressionContainer", "TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "ParenthesizedExpression"].includes(node.type)) node = astNode(node.expression);
  if (node?.type === "StringLiteral") return String(node.value);
  if (node?.type === "TemplateLiteral" && astNodeArray(node.expressions).length === 0) {
    return astNodeArray(node.quasis).map((quasi) => (quasi.value as { cooked?: string }).cooked ?? "").join("");
  }
  return undefined;
}

function excludedCall(node: AstNode): boolean {
  if (node.type !== "CallExpression" && node.type !== "OptionalCallExpression") return false;
  const callee = callName(node);
  if (!callee) return false;
  const root = callee.split(".")[0]!;
  return FIXTURE_CALLS.has(root) || TRANSLATION_CALLS.has(root) || root === "i18n" || root === "intl";
}

type ReportBinding = Readonly<{ owner: "test" | "assert"; member?: string; namespace?: true }>;
type ReportNamespace = {
  exports: Set<string>;
  namespaces: Map<string, ReportNamespace>;
  contexts: Map<ReportNamespaceContext | undefined, ReportNamespaceContext>;
};
type ReportNamespaceContext = {
  namespace: ReportNamespace;
  parent?: ReportNamespaceContext;
  resolved: Map<string, boolean>;
};
type ReportScope = {
  parent?: ReportScope;
  varScope?: ReportScope;
  bindings: Map<string, ReportBinding | null>;
  resolved: Map<string, ReportBinding | null>;
  present: Set<string>;
  children: ReportScope[];
  requests: Set<string>;
  namespaces: Map<string, ReportNamespace>;
  namespaceContext?: ReportNamespaceContext;
};
type ReportCall = { node: AstNode; scope: ReportScope; root: string; protected: boolean; parentData?: ReportData; translations?: ReportData };
type ReportData = { call: ReportCall; parent?: ReportData; inverse?: true; suppressed?: boolean; payloadSuppressed?: boolean };
const REPORT_WRAPPERS = new Set(["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "ParenthesizedExpression"]);

function reportExpression(node: AstNode | undefined): AstNode | undefined {
  while (node && REPORT_WRAPPERS.has(node.type)) node = astNode(node.expression);
  return node;
}

function reportScope(parent?: ReportScope, functionBoundary = false): ReportScope {
  const scope: ReportScope = { ...(parent ? { parent } : {}), ...(!functionBoundary && parent ? { varScope: parent.varScope ?? parent } : {}),
    bindings: new Map(), resolved: new Map(), present: new Set(), children: [], requests: new Set(), namespaces: new Map(),
    ...(parent?.namespaceContext ? { namespaceContext: parent.namespaceContext } : {}) };
  parent?.children.push(scope);
  return scope;
}

/** Keep namespace exports shared while each declaration keeps its own locals. */
function reportNamespace(scope: ReportScope, node: AstNode, exported?: ReportNamespace): Readonly<{ namespace: ReportNamespace; context: ReportNamespaceContext }> {
  // Babel represents a dotted declaration as one TSQualifiedName, not as
  // nested declaration bodies. Follow those native left/right nodes once.
  const segments: AstNode[] = [];
  let id = astNode(node.id);
  while (id?.type === "TSQualifiedName") {
    const right = astNode(id.right);
    if (!right) throw new InputError("Code writing namespace cannot be mapped to lexical owners.", "writing_code_mapping_invalid");
    segments.push(right);
    id = astNode(id.left);
  }
  if (id) segments.push(id);
  segments.reverse();
  let siblings = exported?.namespaces ?? scope.namespaces;
  let parentContext = scope.namespaceContext;
  let namespace: ReportNamespace | undefined;
  let context: ReportNamespaceContext | undefined;
  for (const segment of segments) {
    const value = segment.type === "StringLiteral" ? String(segment.value) : name(segment);
    if (value === undefined) throw new InputError("Code writing namespace cannot be mapped to lexical owners.", "writing_code_mapping_invalid");
    if (segment.type !== "StringLiteral") {
      if (namespace) namespace.exports.add(value);
      else {
        scope.bindings.set(value, null);
        exported?.exports.add(value);
      }
    }
    const key = `${segment.type}:${value}`;
    let selected = siblings.get(key);
    if (!selected) {
      selected = { exports: new Set(), namespaces: new Map(), contexts: new Map() };
      siblings.set(key, selected);
    }
    let selectedContext = selected.contexts.get(parentContext);
    if (!selectedContext) {
      selectedContext = { namespace: selected, ...(parentContext ? { parent: parentContext } : {}), resolved: new Map() };
      selected.contexts.set(parentContext, selectedContext);
    }
    namespace = selected;
    context = selectedContext;
    parentContext = selectedContext;
    siblings = selected.namespaces;
  }
  if (!namespace || !context) throw new InputError("Code writing namespace cannot be mapped to lexical owners.", "writing_code_mapping_invalid");
  return { namespace, context };
}

/** Resolve each namespace-context/name pair once, including later exports. */
function reportNamespaceExport(context: ReportNamespaceContext | undefined, identifier: string): boolean {
  const visited: ReportNamespaceContext[] = [];
  let present = false;
  for (let current = context; current; current = current.parent) {
    const known = current.resolved.get(identifier);
    if (known !== undefined) { present = known; break; }
    visited.push(current);
    if (current.namespace.exports.has(identifier)) { present = true; break; }
  }
  for (const current of visited) current.resolved.set(identifier, present);
  return present;
}

function reportBinding(scope: ReportScope, identifier: string): ReportBinding | null {
  return scope.resolved.get(identifier) ?? null;
}

/** Resolve collected scope frames once; calls never scan nodes or ancestors. */
function resolveReportScopes(root: ReportScope): void {
  const active = new Map<string, ReportBinding | null>();
  type Restore = Readonly<{ name: string; present: boolean; value: ReportBinding | null }>;
  const pending: Array<{ scope: ReportScope; restore?: readonly Restore[] }> = [{ scope: root }];
  while (pending.length) {
    const frame = pending.pop()!;
    if (frame.restore) {
      for (const previous of frame.restore) {
        if (previous.present) active.set(previous.name, previous.value);
        else active.delete(previous.name);
      }
      continue;
    }
    const restore: Restore[] = [];
    for (const [name, value] of frame.scope.bindings) {
      restore.push({ name, present: active.has(name), value: active.get(name) ?? null });
      active.set(name, value);
    }
    for (const name of frame.scope.requests) {
      const namespaceExport = reportNamespaceExport(frame.scope.namespaceContext, name);
      frame.scope.resolved.set(name, namespaceExport ? null : active.get(name) ?? null);
      if (namespaceExport || active.has(name)) frame.scope.present.add(name);
    }
    pending.push({ scope: frame.scope, restore });
    for (let index = frame.scope.children.length - 1; index >= 0; index -= 1) pending.push({ scope: frame.scope.children[index]! });
  }
}

function reportCallee(node: AstNode | undefined): Readonly<{ root: string; members: readonly string[]; static: boolean }> | undefined {
  const members: string[] = [];
  let exact = true;
  while (node) {
    if (REPORT_WRAPPERS.has(node.type)) { node = astNode(node.expression); continue; }
    if (node.type === "Identifier") return { root: String(node.name), members: members.reverse(), static: exact };
    if (node.type !== "MemberExpression" && node.type !== "OptionalMemberExpression") return undefined;
    const property = astNode(node.property);
    const member = node.computed === true ? property?.type === "StringLiteral" ? String(property.value) : undefined : name(property);
    if (member === undefined) exact = false;
    else members.push(member);
    node = astNode(node.object);
  }
  return undefined;
}

function reportString(node: AstNode | undefined): boolean {
  if (!node) return false;
  if (node.type === "StringLiteral" || node.type === "TemplateLiteral") return true;
  if (node.type === "BinaryExpression" && node.operator === "+") return reportString(astNode(node.left)) || reportString(astNode(node.right));
  if (node.type === "ConditionalExpression") return reportString(astNode(node.consequent)) && reportString(astNode(node.alternate));
  if (REPORT_WRAPPERS.has(node.type)) return reportString(astNode(node.expression));
  return false;
}

const NATIVE_MESSAGE_ERRORS = new Set(["Error", "EvalError", "RangeError", "ReferenceError", "SyntaxError", "TypeError", "URIError"]);

function reportMessage(node: AstNode | undefined, nativeErrors: WeakMap<AstNode, ReportScope>): AstNode | undefined {
  if (reportString(node)) return node;
  node = reportExpression(node);
  const constructor = node?.type === "NewExpression" ? reportExpression(astNode(node.callee)) : undefined;
  const constructorName = constructor?.type === "Identifier" ? String(constructor.name) : undefined;
  const scope = node ? nativeErrors.get(node) : undefined;
  if (node && constructorName && NATIVE_MESSAGE_ERRORS.has(constructorName) && scope && !scope.present.has(constructorName)) {
    const message = astNodeArray(node.arguments)[0];
    if (reportString(message)) return message;
  }
  return undefined;
}

/** Node's declared report/message slots, never actual, expected, error or option data. */
function reportSlot(call: ReportCall, nativeErrors: WeakMap<AstNode, ReportScope>): Readonly<{ value: AstNode; kind: "prose" | "label" }> | undefined {
  const callee = reportCallee(astNode(call.node.callee));
  const binding = reportBinding(call.scope, call.root);
  if (!callee?.static || !binding) return undefined;
  const args = astNodeArray(call.node.arguments);
  const spread = args.findIndex((argument) => argument.type === "SpreadElement");
  const path = binding.namespace ? [...callee.members] : [binding.member ?? "default", ...callee.members];
  let index: number | undefined;
  if (binding.owner === "test") {
    if (path[0] === "default") path[0] = "test";
    if (path[0] === "test" && ["test", "it", "describe", "suite"].includes(path[1] ?? "")) path.shift();
    if (["test", "it", "describe", "suite"].includes(path[0] ?? "") && (path.length === 1 || path.length === 2 && ["skip", "only", "todo"].includes(path[1]!))) index = 0;
    return index !== undefined && (spread < 0 || spread > index) && reportString(args[index]) ? { value: args[index]!, kind: "label" } : undefined;
  }
  if (path[0] === "default" || path[0] === "strict") path[0] = "assert";
  if (path[0] === "assert" && path[1] === "strict") path.splice(1, 1);
  const method = path[0] === "assert" ? path.length === 1 ? "ok" : path.length === 2 ? path[1] : undefined : path.length === 1 ? path[0] : undefined;
  if (method === "ok") index = 1;
  else if (["equal", "notEqual", "deepEqual", "notDeepEqual", "strictEqual", "notStrictEqual", "deepStrictEqual", "notDeepStrictEqual", "partialDeepStrictEqual", "match", "doesNotMatch"].includes(method ?? "")) index = 2;
  else if (method === "fail" && spread < 0) index = args.length === 1 ? 0 : args.length >= 3 && args.length <= 5 ? 2 : undefined;
  else if ((method === "throws" || method === "rejects") && spread < 0) index = args.length === 2 && reportString(args[1]) ? 1 : args.length === 3 && !reportString(args[1]) ? 2 : undefined;
  else if (method === "doesNotThrow" || method === "doesNotReject") index = args.length >= 2 && reportString(args[1]) ? 1 : args.length === 3 && spread < 0 ? 2 : undefined;
  const message = index === undefined || spread >= 0 && spread <= index ? undefined : reportMessage(args[index], nativeErrors);
  return message ? { value: message, kind: "prose" } : undefined;
}

function reportDataSuppressed(group: ReportData): boolean {
  const visited: ReportData[] = [];
  let result = false;
  for (let current: ReportData | undefined = group; current; current = current.parent) {
    if (current.suppressed !== undefined) { result = current.suppressed; break; }
    visited.push(current);
    const bound = reportBinding(current.call.scope, current.call.root) !== null;
    if (current.inverse ? !bound : bound) { result = true; break; }
  }
  for (const current of visited) current.suppressed = result;
  return result;
}

function reportPayloadSuppressed(group: ReportData): boolean {
  const visited: ReportData[] = [];
  let result = false;
  for (let current: ReportData | undefined = group; current; current = current.parent) {
    if (current.payloadSuppressed !== undefined) { result = current.payloadSuppressed; break; }
    visited.push(current);
    if (reportBinding(current.call.scope, current.call.root)?.owner === "assert") { result = true; break; }
  }
  for (const current of visited) current.payloadSuppressed = result;
  return result;
}

/** Select literal fragments only. Interpolations and identifiers are not evaluated. */
function literalParts(node: AstNode | undefined, sentenceStart = false): readonly LiteralPart[] {
  if (!node) return [];
  if (node.type === "StringLiteral" || node.type === "TemplateElement") return [{ node, ...(sentenceStart ? { sentenceStart: true } : {}) }];
  if (node.type === "TemplateLiteral") return astNodeArray(node.quasis).map((quasi, index) => ({ node: quasi, ...(sentenceStart && index === 0 ? { sentenceStart: true as const } : {}) }));
  if (node.type === "BinaryExpression" && node.operator === "+") return [...literalParts(astNode(node.left), sentenceStart), ...literalParts(astNode(node.right))];
  if (node.type === "ConditionalExpression") return [...literalParts(astNode(node.consequent), sentenceStart), ...literalParts(astNode(node.alternate), sentenceStart)];
  if (node.type === "TSAsExpression" || node.type === "TSSatisfiesExpression" || node.type === "TSNonNullExpression" || node.type === "ParenthesizedExpression") return literalParts(astNode(node.expression), sentenceStart);
  return [];
}

function objectText(node: AstNode | undefined, keys: ReadonlySet<string>): readonly LiteralPart[] {
  if (node?.type !== "ObjectExpression") return [];
  return astNodeArray(node.properties).flatMap((property) => {
    if (property.type !== "ObjectProperty" || property.computed === true || property.shorthand === true) return [];
    const key = astNode(property.key);
    const keyName = key?.type === "StringLiteral" ? String(key.value) : name(key);
    return keyName && keys.has(keyName) ? literalParts(astNode(property.value), true) : [];
  });
}

/** A complete stdout record format is data, not prose in its authored keys. */
function stdoutParts(node: AstNode | undefined): readonly LiteralPart[] {
  if (!node) return [];
  const fragments: LiteralPart[] = [];
  const sequence: string[] = [];
  const pending: Array<{ node: AstNode; sentenceStart: boolean }> = [{ node, sentenceStart: true }];
  let protocol = true;
  const literal = (part: AstNode, sentenceStart: boolean): void => {
    const text = part.type === "TemplateElement" ? (part.value as { cooked?: unknown }).cooked : part.value;
    fragments.push({ node: part, ...(sentenceStart ? { sentenceStart: true } : {}) });
    if (typeof text !== "string" || text.includes("\0")) protocol = false;
    sequence.push(typeof text === "string" ? text : "");
  };
  while (pending.length) {
    const part = pending.pop()!;
    const current = part.node;
    if (current.type === "StringLiteral" || current.type === "TemplateElement") literal(current, part.sentenceStart);
    else if (current.type === "TemplateLiteral") {
      const quasis = astNodeArray(current.quasis);
      const expressions = astNodeArray(current.expressions);
      for (const [index, quasi] of quasis.entries()) {
        literal(quasi, part.sentenceStart && index === 0);
        if (expressions[index]) sequence.push("\0");
      }
    } else if (current.type === "BinaryExpression" && current.operator === "+") {
      const left = astNode(current.left); const right = astNode(current.right);
      if (right) pending.push({ node: right, sentenceStart: false });
      if (left) pending.push({ node: left, sentenceStart: part.sentenceStart });
    } else if (current.type === "ConditionalExpression") {
      // Keep both authored alternatives eligible; neither establishes one
      // complete unconditional machine-output sequence.
      protocol = false;
      const yes = astNode(current.consequent); const no = astNode(current.alternate);
      if (no) pending.push({ node: no, sentenceStart: part.sentenceStart });
      if (yes) pending.push({ node: yes, sentenceStart: part.sentenceStart });
    } else if (["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "ParenthesizedExpression"].includes(current.type)) {
      const expression = astNode(current.expression);
      if (expression) pending.push({ node: expression, sentenceStart: part.sentenceStart });
    } else sequence.push("\0");
  }
  if (!protocol) return fragments;
  const rows = sequence.join("").split(/\r?\n/u);
  if (rows.pop() !== "" || rows.length < 1) return fragments;
  for (const row of rows) {
    const field = /^([a-z][a-z\d_]*(?:[.-][a-z\d_]+)*)=\0$/u.exec(row);
    if (!field) return fragments;
  }
  return [];
}

function isCommand(node: AstNode | undefined, bindings: ReadonlySet<string>, constructors: ReadonlySet<string>, cache: WeakMap<AstNode, boolean>): boolean {
  const chain: AstNode[] = [];
  let result = false;
  while (node) {
    const known = cache.get(node);
    if (known !== undefined) { result = known; break; }
    chain.push(node);
    if (node.type === "Identifier") { result = bindings.has(String(node.name)); break; }
    if (node.type === "NewExpression") { result = constructors.has(callName(node) ?? ""); break; }
    const callee = node.type === "CallExpression" ? astNode(node.callee) : undefined;
    node = callee?.type === "MemberExpression" && callee.computed !== true ? astNode(callee.object) : undefined;
  }
  for (const item of chain) cache.set(item, result);
  return result;
}

/** Only explicit display/message APIs admit an object value as prose. */
function callText(node: AstNode, commandBindings: ReadonlySet<string>, commandConstructors: ReadonlySet<string>, commandCache: WeakMap<AstNode, boolean>): readonly LiteralPart[] {
  const args = astNodeArray(node.arguments);
  const callee = callName(node) ?? "";
  if (node.type === "NewExpression" && ERROR_CONSTRUCTORS.test(callee.split(".").at(-1)!)) return literalParts(args[0], true);
  if (/^console\.(?:log|info|warn|error|debug|trace)$/u.test(callee)) return args.flatMap((arg, index) => literalParts(arg, index === 0));
  if (callee === "process.stdout.write") return stdoutParts(args[0]);
  if (callee === "process.stderr.write") return literalParts(args[0], true);
  if (/^(?:(?:window|globalThis)\.)?(?:alert|confirm|prompt)$/u.test(callee)) return literalParts(args[0], true);
  if (/^toast(?:\.(?:success|error|warning|info|message))?$/u.test(callee)) {
    return [...literalParts(args[0], true), ...objectText(args[0], new Set(["title", "description"]))];
  }
  const receiver = astNode(astNode(node.callee)?.object);
  if (!isCommand(receiver, commandBindings, commandConstructors, commandCache)) return [];
  const method = name(astNode(astNode(node.callee)?.property));
  if (method === "description") return literalParts(args[0], true);
  if (method === "option" || method === "requiredOption" || method === "argument" || method === "addHelpText") return literalParts(args[1], true);
  return [];
}

/**
 * Extract explicit presentation text, not all literals or arbitrary object values.
 * Babel supplies the rendered text; decoded spans are not decoded a second time.
 * Each span stays on its physical source line; escaped newlines are not lines.
 * A supplied parse must belong to this exact source, as at the syntax judge.
 */
export function codeWritingSpans(path: string, source: string, parsed: ParseResult = parseWritingCode(path, source)): readonly WritingSpan[] {
  if (parsed.errors?.length) throw parsed.errors[0];
  type Group = { kind: "prose" | "label"; inline: boolean; baseInline: boolean; unit: string; segment: number; first: boolean; seenWord: boolean };
  type JsxContext = Readonly<{ tag: string; attributes: ReadonlyMap<string, string | undefined>; group: Group }>;
  type Context = Readonly<{ blocked: boolean; presentationOnly?: boolean; parentType?: string; jsx?: JsxContext; diagnosticPosition?: boolean; diagnosticObject?: boolean;
    scope: ReportScope; namespaceMembers?: ReportNamespace; namespaceExport?: ReportNamespace; scopeEstablished?: boolean; decoratorScope?: ReportScope | undefined; variableKind?: string; reportProtected?: boolean; reportData?: ReportData; translations?: ReportData }>;
  const contexts = new WeakMap<AstNode, Context>();
  const commandCache = new WeakMap<AstNode, boolean>();
  const excluded: Array<{ start: number; end: number }> = [];
  const commands = new Set<string>();
  const constructors = new Set<string>();
  const spans: Array<WritingSpan & { offset: number; reportData?: ReportData }> = [];
  const moduleScope = reportScope(undefined, true);
  const reportRoots = new Set<string>();
  const reportCalls: ReportCall[] = [];
  const nativeErrors = new WeakMap<AstNode, ReportScope>();
  let activeReportData: ReportData | undefined;
  let nextGroup = 0;
  const group = (kind: Group["kind"], inline: boolean, offset: number, origin = "jsx"): Group => ({ kind, inline, baseInline: inline,
    unit: `code-${origin}:${path}:${offset}:${nextGroup++}`, segment: 0, first: true, seenWord: false });
  const boundary = (current: Group): void => { current.segment += 1; current.first = true; current.seenWord = false; current.inline = current.baseInline; };
  // Test helpers can construct messages outside a test callback. Their comments
  // remain authored prose, while fixture literals keep their original meaning.
  const fixtureSource = /(?:^|\/)(?:test|tests|__tests__|fixtures|__fixtures__|test-fixtures)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/iu.test(path.replaceAll("\\", "/"));
  const fixturePayload = /(?:^|\/)(?:fixtures|__fixtures__|test-fixtures)(?:\/|$)/iu.test(path.replaceAll("\\", "/"));
  const lineStarts = [0];
  for (const match of source.matchAll(/\r\n|[\r\n\u2028\u2029]/gu)) lineStarts.push(match.index + match[0].length);
  const physicalLine = (offset: number): number => {
    let low = 0;
    let high = lineStarts.length;
    while (low + 1 < high) {
      const middle = Math.floor((low + high) / 2);
      if (lineStarts[middle]! <= offset) low = middle;
      else high = middle;
    }
    return low + 1;
  };
  const emit = (start: number, end: number, cooked: string, mode: "js" | "jsx", kind: WritingSpan["kind"], sentenceStart = false, current?: Group): void => {
    const raw = source.slice(start, end);
    let rawIndex = 0;
    let cookedIndex = 0;
    let cookedStart = 0;
    let physicalStart = start;
    let opener = sentenceStart;
    const flush = (): void => {
      const rendered = cooked.slice(cookedStart, cookedIndex);
      const text = current ? rendered : rendered.trim();
      if (text) {
        spans.push({ line: physicalLine(physicalStart), text, kind, offset: physicalStart, decoded: true,
          ...(activeReportData ? { reportData: activeReportData } : {}),
          ...(current ? { unit: `${current.unit}:${current.segment}` } : {}),
          ...(current ? current.first ? { sentenceStart: true } : {} : opener ? { sentenceStart: true } : {}) });
        if (current) { current.first = false; if (/\p{L}/u.test(text)) { current.seenWord = true; current.inline = true; } }
        opener = false;
      }
    };
    // This is an offset map, not another decoder: all emitted characters come
    // from Babel. Consume lexical units only to locate physical line breaks.
    const entities = new Map<number, string>();
    if (mode === "jsx") for (const match of raw.matchAll(/&(?:#(?:x[\da-fA-F]+|\d+)|[A-Za-z][A-Za-z\d]{0,9});/gu)) entities.set(match.index, match[0]);
    while (rawIndex < raw.length) {
      const continuation = mode === "js" && raw[rawIndex] === "\\"
        ? /^(?:\r\n|[\r\n\u2028\u2029])/u.exec(raw.slice(rawIndex + 1, rawIndex + 3)) : null;
      const newline = /^(?:\r\n|[\r\n\u2028\u2029])/u.exec(raw.slice(rawIndex, rawIndex + 2));
      if (continuation || newline) {
        flush();
        const separatorStart = cookedIndex;
        if (!continuation) cookedIndex += cooked.startsWith("\r\n", cookedIndex) ? 2 : 1;
        rawIndex += continuation ? 1 + continuation[0].length : newline![0].length;
        cookedStart = current && !continuation ? separatorStart : cookedIndex;
        physicalStart = start + rawIndex;
        continue;
      }
      if (mode === "js" && raw[rawIndex] === "\\") {
        const escape = /^\\(?:u\{[\da-fA-F]+\}|u[\da-fA-F]{4}|x[\da-fA-F]{2}|[0-3][0-7]{0,2}|[4-7][0-7]?|[^])/u.exec(raw.slice(rawIndex, rawIndex + 12));
        if (!escape) throw new InputError("Code writing text cannot be mapped to physical source lines.", "writing_code_mapping_invalid");
        cookedIndex += (escape[0].startsWith("\\u{") || escape[0].codePointAt(1)! > 0xffff) && cooked.codePointAt(cookedIndex)! > 0xffff ? 2 : 1;
        rawIndex += escape[0].length;
        continue;
      }
      const entity = entities.get(rawIndex);
      if (entity && (entity.startsWith("&#") || entity === escapedAmpersand || cooked[cookedIndex] !== "&")) {
        cookedIndex += cooked.codePointAt(cookedIndex)! > 0xffff ? 2 : 1;
        rawIndex += entity.length;
        continue;
      }
      rawIndex += 1;
      cookedIndex += 1;
    }
    if (cookedIndex !== cooked.length) throw new InputError("Code writing text cannot be mapped to physical source lines.", "writing_code_mapping_invalid");
    flush();
  };
  const emitLiteral = (part: LiteralPart, kind: WritingSpan["kind"], mode: "js" | "jsx" = "js", current?: Group): void => {
    const { node } = part;
    if (typeof node.start !== "number" || typeof node.end !== "number") return;
    const quote = node.type === "StringLiteral" ? 1 : 0;
    const cooked = node.type === "TemplateElement" ? (node.value as { cooked?: unknown }).cooked : node.value;
    if (typeof cooked !== "string") throw new InputError("Code writing text has no parsed string value.", "writing_code_mapping_invalid");
    emit(node.start + quote, node.end - quote, cooked, mode, kind, part.sentenceStart === true, current);
  };
  const opaque = (current: Group, offset: number): void => {
    spans.push({ line: physicalLine(offset), text: "", kind: current.kind, unit: `${current.unit}:${current.segment}`,
      opaque: true, decoded: true, offset, ...(activeReportData ? { reportData: activeReportData } : {}) });
    current.first = false; current.seenWord = true; current.inline = true;
  };
  const renderedExpression = (node: AstNode | undefined, current: Group): void => {
    if (!node) return;
    if (node.type === "StringLiteral") { emitLiteral({ node }, current.kind, "js", current); return; }
    if (node.type === "TemplateLiteral") {
      const quasis = astNodeArray(node.quasis); const expressions = astNodeArray(node.expressions);
      for (const [index, quasi] of quasis.entries()) {
        emitLiteral({ node: quasi }, current.kind, "js", current);
        if (expressions[index]) opaque(current, Number(expressions[index]!.start));
      }
      return;
    }
    if (node.type === "BinaryExpression" && node.operator === "+") { renderedExpression(astNode(node.left), current); renderedExpression(astNode(node.right), current); return; }
    if (["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "ParenthesizedExpression"].includes(node.type)) { renderedExpression(astNode(node.expression), current); return; }
    if (node.type === "ConditionalExpression") {
      const continuation = current.seenWord;
      opaque(current, Number(node.start));
      for (const branch of [astNode(node.consequent), astNode(node.alternate)]) if (branch) {
        const alternative = group(current.kind, current.inline, Number(branch.start));
        if (continuation) opaque(alternative, Number(branch.start));
        renderedExpression(branch, alternative);
      }
      return;
    }
    if (node.type !== "JSXEmptyExpression") opaque(current, Number(node.start));
  };
  // This shallow import pre-scan is not another AST traversal. The native
  // walker below propagates context directly to each immediate child once.
  for (const node of astNodeArray(parsed.program.body)) {
    if (node.type !== "ImportDeclaration" || node.importKind === "type") continue;
    const source = String(astNode(node.source)?.value);
    for (const item of astNodeArray(node.specifiers)) {
      if (item.importKind === "type") continue;
      const local = name(astNode(item.local));
      const imported = astNode(item.imported);
      const member = imported?.type === "StringLiteral" ? String(imported.value) : name(imported);
      if (source === "commander") {
        if (member === "Command") constructors.add(String(local));
        if (member === "program") commands.add(String(local));
      }
      if (local && (source === "node:test" || source === "node:assert/strict")) {
        moduleScope.bindings.set(local, { owner: source === "node:test" ? "test" : "assert",
          ...(item.type === "ImportNamespaceSpecifier" ? { namespace: true } : { member: member ?? "default" }) });
        reportRoots.add(local);
      } else if (local) moduleScope.bindings.set(local, null);
    }
  }
  walkAst(parsed, (node) => {
    const inherited: Context = contexts.get(node) ?? { blocked: fixtureSource, scope: moduleScope };
    let scope = inherited.scope;
    const namespaceExport = inherited.namespaceExport ?? (node.type === "TSImportEqualsDeclaration" && node.isExport === true ? inherited.namespaceMembers : undefined);
    let namespaceMembers: ReportNamespace | undefined;
    let functionBody: AstNode | undefined;
    let parameterScope = false;
    if (reportRoots.size) {
      if (["FunctionDeclaration", "ClassDeclaration", "TSEnumDeclaration", "TSDeclareFunction"].includes(node.type)
        || node.type === "TSImportEqualsDeclaration" && node.importKind !== "type" && node.isTypeOnly !== true) {
        for (const declared of bindingNames(astNode(node.id))) {
          scope.bindings.set(declared, null);
          namespaceExport?.exports.add(declared);
        }
      }
      if (["FunctionDeclaration", "FunctionExpression", "ArrowFunctionExpression", "ObjectMethod", "ClassMethod", "ClassPrivateMethod"].includes(node.type)) {
        scope = reportScope(scope, true);
        parameterScope = true;
        if (node.type === "FunctionExpression") for (const declared of bindingNames(astNode(node.id))) scope.bindings.set(declared, null);
        for (const parameter of astNodeArray(node.params)) for (const declared of bindingNames(parameter.type === "TSParameterProperty" ? astNode(parameter.parameter) : parameter)) scope.bindings.set(declared, null);
        functionBody = astNode(node.body);
      } else if (node.type === "ClassDeclaration" || node.type === "ClassExpression") {
        scope = reportScope(scope);
        for (const declared of bindingNames(astNode(node.id))) scope.bindings.set(declared, null);
      } else if (node.type === "StaticBlock") {
        scope = reportScope(scope, true);
      } else if (node.type === "TSModuleDeclaration") {
        const shared = reportNamespace(scope, node, namespaceExport);
        scope = reportScope(scope, true);
        scope.namespaceContext = shared.context;
        namespaceMembers = shared.namespace;
      } else if (node.type === "TSEnumDeclaration") {
        scope = reportScope(scope, true);
        for (const member of astNodeArray(node.members ?? astNode(node.body)?.members)) {
          const id = astNode(member.id);
          const declared = id?.type === "StringLiteral" ? String(id.value) : name(id);
          if (declared) scope.bindings.set(declared, null);
        }
      } else if (["BlockStatement", "TSModuleBlock", "CatchClause", "ForStatement", "ForOfStatement", "ForInStatement", "SwitchStatement"].includes(node.type) && !inherited.scopeEstablished) {
        scope = reportScope(scope);
        if (node.type === "CatchClause") for (const declared of bindingNames(astNode(node.param))) scope.bindings.set(declared, null);
      }
      if (node.type === "VariableDeclarator") for (const declared of bindingNames(astNode(node.id))) {
        (inherited.variableKind === "var" ? scope.varScope ?? scope : scope).bindings.set(declared, null);
        namespaceExport?.exports.add(declared);
      }
    }
    let reportData = inherited.reportData;
    let translations = inherited.translations;
    let reportCall: ReportCall | undefined;
    if (reportRoots.size && ["CallExpression", "OptionalCallExpression", "NewExpression"].includes(node.type)) {
      const callee = reportCallee(astNode(node.callee));
      const constructor = node.type === "NewExpression" ? reportExpression(astNode(node.callee)) : undefined;
      if (constructor?.type === "Identifier" && NATIVE_MESSAGE_ERRORS.has(String(constructor.name))) {
        scope.requests.add(String(constructor.name));
        nativeErrors.set(node, scope);
      }
      if (callee && reportRoots.has(callee.root)) {
        scope.requests.add(callee.root);
        reportCall = { node, scope, root: callee.root, protected: true, ...(reportData ? { parentData: reportData } : {}) };
        reportCalls.push(reportCall);
        reportData = { call: reportCall, ...(reportData ? { parent: reportData } : {}) };
      }
      if (callee && (TRANSLATION_CALLS.has(callee.root) || callee.root === "i18n" || callee.root === "intl")) {
        scope.requests.add(callee.root);
        const translationCall = reportCall ?? { node, scope, root: callee.root, protected: true };
        translations = { call: translationCall, inverse: true, ...(translations ? { parent: translations } : {}) };
      }
      if (reportCall && translations) reportCall.translations = translations;
    }
    activeReportData = reportData;
    let jsx = inherited.jsx;
    let literalElement = false;
    let nonEnglish = false;
    if (node.type === "JSXFragment" && !jsx) jsx = { tag: "", attributes: new Map(), group: group("prose", false, Number(node.start)) };
    if (node.type === "JSXElement") {
      const opening = astNode(node.openingElement);
      const tag = (name(astNode(opening?.name)) ?? "").split(".").at(-1)!.toLowerCase();
      const attributes = new Map<string, string | undefined>();
      for (const item of astNodeArray(opening?.attributes)) {
        if (item.type !== "JSXAttribute") continue;
        const key = name(astNode(item.name));
        if (key) attributes.set(key.toLowerCase(), staticString(astNode(item.value)));
      }
      const role = attributes.get("role");
      const parent = jsx?.group ?? group("prose", false, Number(node.start));
      const flow = writingMarkupFlow(tag, role?.trim().toLowerCase().split(/\s+/u) ?? [], parent);
      literalElement = flow.excluded === true;
      if (!inherited.blocked && flow.boundary) boundary(parent);
      if (!inherited.blocked && flow.opaque) opaque(parent, Number(node.start));
      const current = flow.boundary && !literalElement ? group(flow.kind, flow.inline, Number(node.start)) : parent;
      jsx = { tag, attributes, group: current };
      const languageKey = attributes.has("lang") ? "lang" : attributes.has("xml:lang") ? "xml:lang" : undefined;
      if (languageKey) nonEnglish = !/^en(?:-|$)/iu.test(attributes.get(languageKey) ?? "");
      if (nonEnglish && !inherited.blocked && !literalElement && !flow.boundary) opaque(parent, Number(node.start));
      // Only literal/quote elements exclude comments. A test callback or a
      // translation expression does not make its own comments fixture data.
      if (literalElement && typeof node.start === "number" && typeof node.end === "number") excluded.push({ start: node.start, end: node.end });
    }
    const blocked = inherited.blocked || literalElement || nonEnglish || excludedCall(node);
    const expression = node.type === "JSXExpressionContainer" && inherited.parentType !== "JSXAttribute" ? astNode(node.expression) : undefined;
    const renderedContainer = expression !== undefined && expression.type !== "JSXElement" && expression.type !== "JSXFragment";
    const attributeName = node.type === "JSXAttribute" ? name(astNode(node.name))?.toLowerCase() : undefined;
    const humanAttribute = attributeName !== undefined && (WRITING_MARKUP.textAttributes.has(attributeName)
      || (attributeName === "value" && jsx?.tag === "input" && WRITING_MARKUP.inputLabelTypes.has(jsx.attributes.get("type") ?? "")));
    const presentationOnly = inherited.presentationOnly === true && node.type !== "JSXElement" && node.type !== "JSXFragment";
    const reportProtected = inherited.reportProtected === true || fixturePayload || literalElement || nonEnglish || presentationOnly;
    if (reportCall) reportCall.protected = reportProtected;
    const diagnosticPosition = node.type === "ReturnStatement" || node.type === "ArrowFunctionExpression"
      || (node.type === "CallExpression" && /\.(?:addIssue|reportDiagnostic)$/u.test(callName(node) ?? ""))
      || (["TSAsExpression", "TSSatisfiesExpression", "ParenthesizedExpression"].includes(node.type) && inherited.diagnosticPosition === true);
    const childContext: Context = {
      blocked, presentationOnly: presentationOnly || renderedContainer || humanAttribute, parentType: node.type, ...(jsx ? { jsx } : {}),
      scope, reportProtected, ...(reportData ? { reportData } : {}),
      ...(namespaceMembers ? { namespaceMembers } : node.type === "TSModuleBlock" && inherited.namespaceMembers ? { namespaceMembers: inherited.namespaceMembers } : {}),
      ...(parameterScope ? { decoratorScope: inherited.scope } : inherited.decoratorScope ? { decoratorScope: inherited.decoratorScope } : {}),
      ...(translations ? { translations } : {}),
      ...(node.type === "VariableDeclaration" ? { variableKind: String(node.kind) } : {}),
      ...(diagnosticPosition ? { diagnosticPosition: true } : {}),
      ...(node.type === "ObjectExpression" && inherited.diagnosticPosition ? { diagnosticObject: true } : {}),
    };
    for (const child of astChildren(node)) {
      // Export wrappers only forward a value mask to their declaration. A
      // dotted namespace body is implicitly exported from its outer namespace.
      const childNamespaceExport = node.type === "ExportNamedDeclaration" && child === astNode(node.declaration) ? inherited.namespaceMembers
        : node.type === "VariableDeclaration" && child.type === "VariableDeclarator" ? namespaceExport
        : node.type === "TSModuleDeclaration" && child.type === "TSModuleDeclaration" ? namespaceMembers : undefined;
      const descendantContext = childNamespaceExport ? { ...childContext, namespaceExport: childNamespaceExport } : childContext;
      const outerEvaluation = child.type === "Decorator" || (node.computed === true && child === astNode(node.key))
        || node.type === "SwitchStatement" && child === astNode(node.discriminant);
      contexts.set(child, child === functionBody ? { ...descendantContext, scope: child.type === "BlockStatement" ? reportScope(scope, true) : scope,
        scopeEstablished: child.type === "BlockStatement", decoratorScope: undefined }
        : outerEvaluation ? { ...descendantContext, scope: child.type === "Decorator" ? childContext.decoratorScope ?? inherited.scope : inherited.scope } : descendantContext);
    }
    if (blocked || presentationOnly) return;
    if (node.type === "VariableDeclarator") {
      const init = astNode(node.init);
      if (init?.type === "NewExpression" && constructors.has(callName(init) ?? "") && astNode(node.id)?.type === "Identifier") commands.add(String(astNode(node.id)?.name));
    }
    if (node.type === "JSXText" && typeof node.start === "number" && typeof node.end === "number" && jsx) emit(node.start, node.end, String(node.value), "jsx", jsx.group.kind, false, jsx.group);
    if (renderedContainer && jsx) renderedExpression(expression, jsx.group);
    if (node.type === "JSXAttribute" && humanAttribute) {
      const value = astNode(node.value);
      const current = group("label", true, Number(node.start));
      if (value?.type === "StringLiteral") emitLiteral({ node: value }, "label", "jsx", current);
      else if (value?.type === "JSXExpressionContainer") renderedExpression(astNode(value.expression), current);
    }
    if (node.type === "ObjectProperty" && inherited.diagnosticObject && node.computed !== true && node.shorthand !== true) {
      const key = astNode(node.key);
      const keyName = key?.type === "StringLiteral" ? String(key.value) : name(key);
      // Message fields are explicit diagnostic prose. Names, schema keys,
      // native check contexts and other object values are not selected.
      if (keyName === "message" || keyName === "messageText") {
        for (const part of literalParts(astNode(node.value), true)) emitLiteral(part, "prose");
      }
    }
    if (node.type === "CallExpression" || node.type === "OptionalCallExpression" || node.type === "NewExpression") {
      for (const part of callText(node, commands, constructors, commandCache)) emitLiteral(part, "prose");
    }
  });
  // Resolve only after the one walk has seen lexical and hoisted declarations.
  // Authenticated report slots cross test-data suppression, not literal/quote,
  // translation, localized, or opaque-presentation boundaries.
  activeReportData = undefined;
  if (reportRoots.size) resolveReportScopes(moduleScope);
  for (const call of reportCalls) {
    if (call.protected || call.node.type === "NewExpression" || call.translations && reportDataSuppressed(call.translations)
      || call.parentData && reportPayloadSuppressed(call.parentData)) continue;
    const slot = reportSlot(call, nativeErrors);
    if (slot) renderedExpression(slot.value, group(slot.kind, true, Number(slot.value.start), "node-report"));
  }
  // Merge excluded elements once. Each ordered comment then advances one
  // cursor, including when code elements are nested inside quoted elements.
  excluded.sort((left, right) => left.start - right.start || right.end - left.end);
  const ranges: Array<{ start: number; end: number }> = [];
  for (const range of excluded) {
    const previous = ranges.at(-1);
    if (previous && range.start <= previous.end) previous.end = Math.max(previous.end, range.end);
    else ranges.push({ ...range });
  }
  const comments = [...parsed.comments ?? []].sort((left, right) => (left.start ?? 0) - (right.start ?? 0));
  let rangeIndex = 0;
  let previousLineCommentEnd = -2;
  let previousLineWasProse = false;
  for (const comment of comments) {
    if (typeof comment.start !== "number" || typeof comment.end !== "number") continue;
    while (rangeIndex < ranges.length && ranges[rangeIndex]!.end <= comment.start) rangeIndex += 1;
    const range = ranges[rangeIndex];
    if (range && range.start < comment.end && range.end > comment.start) continue;
    const start = comment.start + 2;
    const end = comment.end - (comment.type === "CommentBlock" ? 2 : 0);
    let offset = start;
    let fenced = false;
    let example = false;
    let opener = !(comment.type === "CommentLine" && previousLineWasProse && previousLineCommentEnd + 1 === physicalLine(start));
    let lastLineWasProse = false;
    for (const raw of source.slice(start, end).split(/\r\n|[\r\n\u2028\u2029]/u)) {
      const text = raw.replace(/^\s*\* ?/u, "").trim();
      lastLineWasProse = false;
      if (!text) opener = true;
      else if (/^(?:```|~~~)/u.test(text)) { fenced = !fenced; opener = true; }
      else if (/^(?:@example\b|examples?\s*:)/iu.test(text)) { example = true; opener = false; }
      else if (text.startsWith("@")) { example = false; opener = false; }
      else if (!fenced && !example && !DIRECTIVE.test(text) && !CODE_LINE.test(text) && !/^(?:>|["'“]|(?:source|quote|quoted|copyright|license|spdx-license-identifier)\s*:)/iu.test(text) && /\p{L}[\p{L}\p{N}]*[^\p{L}\p{N}]+\p{L}/u.test(text)) {
        const prose = text.replace(/(`+)[\s\S]*?\1/gu, " ");
        if (/\p{L}/u.test(prose)) {
          const quotations: RegExpMatchArray[] = [];
          let attributionStart = 0;
          for (const quote of prose.matchAll(/“[^”]*”|"(?:\\.|[^"\\])*"/gu)) {
            if (isExternalWritingQuote(prose.slice(attributionStart, quote.index))) quotations.push(quote);
            attributionStart = quote.index + quote[0].length;
          }
          if (quotations.length) {
            const unit = `code-comment:${path}:${comment.start}:${physicalLine(offset)}`;
            let position = 0;
            for (const quote of quotations) {
              if (quote.index! > position) spans.push({ line: physicalLine(offset), text: prose.slice(position, quote.index), kind: "prose", unit, offset: offset + position,
                ...(position === 0 && opener ? { sentenceStart: true } : {}) });
              spans.push({ line: physicalLine(offset), text: "", kind: "prose", unit, opaque: true, offset: offset + quote.index! });
              position = quote.index! + quote[0].length;
            }
            if (position < prose.length) spans.push({ line: physicalLine(offset), text: prose.slice(position), kind: "prose", unit, offset: offset + position });
          } else spans.push({ line: physicalLine(offset), text: prose, kind: "prose", offset, ...(opener && !text.startsWith("`") ? { sentenceStart: true } : {}) });
          lastLineWasProse = true;
        }
        opener = false;
      } else opener = false;
      offset += raw.length;
      const delimiter = /^(?:\r\n|[\r\n\u2028\u2029])/u.exec(source.slice(offset, offset + 2));
      if (delimiter) offset += delimiter[0].length;
    }
    previousLineCommentEnd = comment.type === "CommentLine" ? physicalLine(end) : -2;
    previousLineWasProse = lastLineWasProse;
  }
  const seen = new Set<string>();
  return spans.sort((left, right) => left.offset - right.offset).filter((span) => {
    if (span.reportData && reportDataSuppressed(span.reportData)) return false;
    const key = canonicalJson([span.offset, span.line, span.text, span.kind, span.unit ?? null, span.opaque ?? null]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map(({ offset: _offset, reportData: _reportData, ...span }) => span);
}
