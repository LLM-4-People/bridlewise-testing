import { canonicalJson } from "../../src/kernel/integrity.ts";
import { parse } from "@babel/parser";

import { escapeHtml } from "../../../shared/markup.ts";
import { WRITING_MARKUP, writingMarkupFlow, isExternalWritingQuote, type WritingSpan } from "../../../shared/writing/policy.ts";
import { InputError } from "../../src/kernel/errors.ts";
import {
  astChildren,
  astNode,
  astNodeArray,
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
  type Context = Readonly<{ blocked: boolean; presentationOnly?: boolean; parentType?: string; jsx?: JsxContext; diagnosticPosition?: boolean; diagnosticObject?: boolean }>;
  const contexts = new WeakMap<AstNode, Context>();
  const commandCache = new WeakMap<AstNode, boolean>();
  const excluded: Array<{ start: number; end: number }> = [];
  const commands = new Set<string>();
  const constructors = new Set<string>();
  const spans: Array<WritingSpan & { offset: number }> = [];
  let nextGroup = 0;
  const group = (kind: Group["kind"], inline: boolean, offset: number): Group => ({ kind, inline, baseInline: inline,
    unit: `code-jsx:${path}:${offset}:${nextGroup++}`, segment: 0, first: true, seenWord: false });
  const boundary = (current: Group): void => { current.segment += 1; current.first = true; current.seenWord = false; current.inline = current.baseInline; };
  // Test helpers can construct messages outside a test callback. Their comments
  // remain authored prose, while fixture literals keep their original meaning.
  const fixtureSource = /(?:^|\/)(?:test|tests|__tests__|fixtures|__fixtures__|test-fixtures)(?:\/|$)|\.(?:test|spec)\.[cm]?[jt]sx?$/iu.test(path.replaceAll("\\", "/"));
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
      opaque: true, decoded: true, offset });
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
    if (node.type !== "ImportDeclaration" || String(astNode(node.source)?.value) !== "commander") continue;
    for (const item of astNodeArray(node.specifiers)) {
      if (name(astNode(item.imported)) === "Command") constructors.add(String(astNode(item.local)?.name));
      if (name(astNode(item.imported)) === "program") commands.add(String(astNode(item.local)?.name));
    }
  }
  walkAst(parsed, (node) => {
    const inherited: Context = contexts.get(node) ?? { blocked: fixtureSource };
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
    const diagnosticPosition = node.type === "ReturnStatement" || node.type === "ArrowFunctionExpression"
      || (node.type === "CallExpression" && /\.(?:addIssue|reportDiagnostic)$/u.test(callName(node) ?? ""))
      || (["TSAsExpression", "TSSatisfiesExpression", "ParenthesizedExpression"].includes(node.type) && inherited.diagnosticPosition === true);
    const childContext: Context = {
      blocked, presentationOnly: presentationOnly || renderedContainer || humanAttribute, parentType: node.type, ...(jsx ? { jsx } : {}),
      ...(diagnosticPosition ? { diagnosticPosition: true } : {}),
      ...(node.type === "ObjectExpression" && inherited.diagnosticPosition ? { diagnosticObject: true } : {}),
    };
    for (const child of astChildren(node)) contexts.set(child, childContext);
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
    const key = canonicalJson([span.offset, span.line, span.text, span.kind, span.unit ?? null, span.opaque ?? null]);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  }).map(({ offset: _offset, ...span }) => span);
}
