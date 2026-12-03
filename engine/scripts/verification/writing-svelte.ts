import { posix } from "node:path";
import { parse, type AST } from "svelte/compiler";

import { ANSWER_STATE_IDS, ANSWER_STATES } from "../../../src/cockpit/response/grammar.ts";
import { extractMarkdownWriting, linkifyStreamText } from "../../../shared/markdown.ts";
import { WRITING_MARKUP, writingMarkupFlow, type MarkupWritingFlow, type WritingSpan } from "../../../shared/writing/policy.ts";
import { astNode, astNodeArray, bindingNames, type AstNode } from "../../src/quality-packs/prevention/ast-helpers.ts";
import { cssWritingSpans } from "./writing-css.ts";
import {
  decodedHtmlWritingValue, htmlWritingAttributeRange, htmlWritingValueLineAt,
  writingPhysicalParts, type LocatedValue,
} from "./writing-html.ts";
import { sourceViewOf } from "./source-view.ts";

type PendingSpan = { -readonly [Key in keyof WritingSpan]: WritingSpan[Key] } & { offset: number; sequence?: number };
type Flow = Omit<MarkupWritingFlow, "inline"> & { inline: boolean; baseInline: boolean; unit: string; seenWord: boolean; segment: number; chunk: number; lines: Map<string, PendingSpan> };

type AnswerImport = "component" | "factory" | "namespace";
type AnswerImports = ReadonlyMap<string, AnswerImport>;
const wordFactories: ReadonlySet<string> = new Set(ANSWER_STATE_IDS.filter((id) => {
  const evidence = ANSWER_STATES[id].evidence;
  return evidence === "subject" || evidence === "reason";
}));

/** Resolve the instance imports that supply the cockpit's visible answer words. */
function answerImports(path: string, root: AST.Root): AnswerImports {
  const imports = new Map<string, AnswerImport>();
  for (const declaration of root.instance?.content.body ?? []) {
    if (declaration.type !== "ImportDeclaration" || astNode(declaration)?.importKind === "type" || typeof declaration.source.value !== "string") continue;
    const specifier = declaration.source.value;
    if (!specifier.startsWith("./") && !specifier.startsWith("../")) continue;
    const target = posix.join(posix.dirname(path), specifier);
    for (const item of declaration.specifiers) {
      if (astNode(item)?.importKind === "type") continue;
      const imported = item.type === "ImportSpecifier" && item.imported.type === "Identifier" ? item.imported.name : undefined;
      if (target === "src/cockpit/response/Answer.svelte" && (item.type === "ImportDefaultSpecifier" || imported === "default")) {
        imports.set(item.local.name, "component");
      } else if (target === "src/cockpit/response/grammar.ts") {
        if (item.type === "ImportNamespaceSpecifier") imports.set(item.local.name, "namespace");
        else if (imported !== undefined && wordFactories.has(imported)) imports.set(item.local.name, "factory");
      }
    }
  }
  return imports;
}

/** Legacy slot directives encode destructuring as expressions in the Svelte AST. */
function slotBindings(node: AstNode): readonly string[] {
  if (node.type === "ObjectExpression") return astNodeArray(node.properties).flatMap((property) => {
    const value = astNode(property.type === "SpreadElement" ? property.argument : property.value);
    return value === undefined ? [] : slotBindings(value);
  });
  if (node.type === "ArrayExpression") return astNodeArray(node.elements).flatMap(slotBindings);
  if (node.type === "SpreadElement" || node.type === "AssignmentExpression") {
    const value = astNode(node.type === "SpreadElement" ? node.argument : node.left);
    return value === undefined ? [] : slotBindings(value);
  }
  return bindingNames(node);
}

/** Limit imported bindings to the fragment in which the compiler keeps them visible. */
function visibleAnswerImports(imports: AnswerImports, fragment: AstNode | undefined, owner?: AstNode, branch?: string): AnswerImports {
  if (imports.size === 0) return imports;
  const locals = astNodeArray(fragment?.nodes).flatMap((child) => {
    if (child.type === "SnippetBlock") return bindingNames(astNode(child.expression));
    return astNodeArray(astNode(child.declaration)?.declarations).flatMap((item) => bindingNames(astNode(item.id)));
  });
  if (owner?.type === "EachBlock" && branch === "body") {
    locals.push(...bindingNames(astNode(owner.context)));
    if (typeof owner.index === "string") locals.push(owner.index);
  } else if (owner?.type === "AwaitBlock") {
    if (branch === "then") locals.push(...bindingNames(astNode(owner.value)));
    if (branch === "catch") locals.push(...bindingNames(astNode(owner.error)));
  } else if (owner?.type === "SnippetBlock") {
    locals.push(...astNodeArray(owner.parameters).flatMap(bindingNames));
  }
  for (const attribute of astNodeArray(owner?.attributes)) {
    if (attribute.type !== "LetDirective") continue;
    const pattern = astNode(attribute.expression);
    locals.push(...(pattern === undefined ? [String(attribute.name)] : slotBindings(pattern)));
  }
  if (!locals.some((name) => imports.has(name))) return imports;
  const visible = new Map(imports);
  for (const name of locals) visible.delete(name);
  return visible;
}

function answerEvidence(attribute: AstNode, imports: AnswerImports): AstNode | undefined {
  const value = Array.isArray(attribute.value) ? astNodeArray(attribute.value) : [astNode(attribute.value)];
  if (value.length !== 1 || value[0]?.type !== "ExpressionTag") return undefined;
  const call = astNode(value[0].expression);
  if (call?.type !== "CallExpression") return undefined;
  const callee = astNode(call.callee);
  if (callee?.type === "Identifier" && imports.get(String(callee.name)) === "factory") return astNodeArray(call.arguments)[0];
  if (callee?.type === "MemberExpression" && !callee.computed && astNode(callee.object)?.type === "Identifier"
    && imports.get(String(astNode(callee.object)?.name)) === "namespace" && wordFactories.has(String(astNode(callee.property)?.name))) {
    return astNodeArray(call.arguments)[0];
  }
  return undefined;
}

/** Static Svelte presentation text. Script values and JS comments stay with the code adapter. */
export function svelteWritingSpans(path: string, source: string, parsed?: AST.Root): readonly WritingSpan[] {
  const sourceView = sourceViewOf(source, path);
  const lineAt = (offset: number): number => sourceView.lineAt(offset);
  const fail = (offset: number, reason = "source range is not representable"): never => {
    throw new SyntaxError(`${path}:${lineAt(offset)}: Svelte writing ${reason}`);
  };
  let root: AST.Root;
  try { root = parsed ?? parse(source, { modern: true, filename: path }); }
  catch (error) {
    const failure = error !== null && typeof error === "object" ? error as Record<string, unknown> : {};
    const position = Array.isArray(failure.position) && typeof failure.position[0] === "number" ? failure.position[0] : 0;
    return fail(position, "parse failed");
  }
  const spans: PendingSpan[] = [];
  const activeUnits = new Set<string>();
  let sequence = 0;
  const flows: Flow[] = [];
  const flow = (kind: Flow["kind"], inline: boolean, offset: number, seenWord = false): Flow => {
    const next: Flow = { kind, inline, baseInline: inline, unit: `svelte:${offset}:${flows.length}`, seenWord, segment: 0, chunk: 0, lines: new Map() };
    flows.push(next);
    return next;
  };
  const boundary = (current: Flow, continuation = true): void => { current.segment += 1; current.seenWord = continuation; current.inline = current.baseInline; };
  const range = (node: AstNode): Readonly<{ start: number; end: number }> => {
    if (typeof node.start !== "number" || typeof node.end !== "number" || node.start < 0 || node.end < node.start || node.end > source.length) return fail(0);
    return { start: node.start, end: node.end };
  };
  const opaque = (current: Flow, offset: number): void => {
    const unit = `${current.unit}:${current.segment}`;
    spans.push({ line: lineAt(offset), text: "", kind: current.kind, unit, opaque: true, decoded: true, offset, sequence: sequence++ });
    activeUnits.add(unit); current.chunk += 1; current.seenWord = true; current.inline = true;
  };
  const emit = (value: LocatedValue, current: Flow): void => {
    for (const [partIndex, part] of value.parts.entries()) {
      const fragments = linkifyStreamText(part.text);
      const prefix = partIndex > 0 ? part.separatorBefore ?? "\n" : "";
      const chunks = prefix === "" ? fragments : [{ kind: "text" as const, text: prefix }, ...fragments];
      for (const fragment of chunks) {
      if (fragment.kind !== "text") { opaque(current, part.offset); continue; }
      const text = fragment.text;
      if (text.length === 0) continue;
      const word = /\p{L}/u.test(text);
      const unit = `${current.unit}:${current.segment}`;
      const key = `${current.segment}:${current.chunk}:${lineAt(part.offset)}`;
      const previous = current.lines.get(key);
      if (previous !== undefined) {
        previous.text += text;
        if (word && !current.seenWord) previous.sentenceStart = true;
      } else current.lines.set(key, { line: lineAt(part.offset), text, kind: current.kind, decoded: true,
        unit, ...(word && !current.seenWord ? { sentenceStart: true as const } : {}), offset: part.offset, sequence: sequence++ });
      if (word) { activeUnits.add(unit); current.seenWord = true; current.inline = true; }
      }
    }
  };
  const textValue = (node: AstNode, parentTag: string, quote?: string): LocatedValue => {
    const { start, end } = range(node);
    if (typeof node.raw !== "string" || typeof node.data !== "string" || source.slice(start, end) !== node.raw) return fail(start);
    if (!/[\r\n]/u.test(node.raw)) return { value: node.data, parts: [{ text: node.data, offset: start }], offset: start };
    const decodePart = (raw: string, offset: number): string => {
      let fragment: AST.Root;
      try {
        fragment = parse(quote === undefined ? `<span>${raw}</span>` : `<span data-writing-value=${quote}${raw}${quote}></span>`, { modern: true, filename: path });
      } catch { return fail(offset); }
      const element = astNodeArray(astNode(astNode(fragment)?.fragment)?.nodes)[0];
      const values = quote === undefined ? astNodeArray(astNode(element?.fragment)?.nodes)
        : astNodeArray(astNodeArray(element?.attributes)[0]?.value);
      if (values.some((entry) => entry.type !== "Text" || typeof entry.data !== "string")) return fail(offset);
      return values.map((entry) => String(entry.data)).join("");
    };
    return decodedHtmlWritingValue(path, source, start, end, node.data,
      { ...(quote === undefined ? { contextTag: parentTag } : { attributeQuote: quote }), normalizeNewlines: true, lineAt, decodePart });
  };
  const literalValue = (node: AstNode): LocatedValue | undefined => {
    const template = node.type === "TemplateElement";
    const value = template && node.value !== null && typeof node.value === "object" ? (node.value as Record<string, unknown>).cooked : node.value;
    if (typeof value !== "string") return undefined;
    const { start, end } = range(node);
    const quote = template ? "`" : source[start];
    if (quote !== "`" && quote !== "\"" && quote !== "'") return fail(start);
    const innerStart = start + (template ? 0 : 1), innerEnd = end - (template ? 0 : 1);
    const raw = source.slice(innerStart, innerEnd);
    if (!/[\r\n]/u.test(raw)) return { value, parts: [{ text: value, offset: innerStart }], offset: innerStart };
    const rawParts = writingPhysicalParts(source, innerStart, innerEnd);
    const parts = rawParts.map((part, index) => {
      const pieceEnd = rawParts[index + 1]?.offset ?? innerEnd;
      const piece = source.slice(part.offset, pieceEnd);
      let fragment: AST.Root;
      try { fragment = parse(`{${quote}${piece}${quote}}`, { modern: true, filename: path }); }
      catch { return fail(part.offset); }
      const expressionTag = astNodeArray(astNode(astNode(fragment)?.fragment)?.nodes)[0];
      const expression = astNode(expressionTag?.expression);
      let decoded: unknown = expression?.value;
      if (quote === "`") {
        const quasi = astNodeArray(expression?.quasis)[0];
        decoded = quasi?.value !== null && typeof quasi?.value === "object" ? (quasi.value as Record<string, unknown>).cooked : undefined;
      }
      if (typeof decoded !== "string") return fail(part.offset);
      return { text: decoded, offset: part.offset, separatorBefore: "" };
    });
    if (parts.map((part) => part.text).join("") !== value) return fail(start);
    return { value, parts, offset: innerStart };
  };
  const expressionValues = (node: AstNode | undefined): readonly LocatedValue[] => {
    if (node === undefined) return [];
    if (node.type === "Literal" || node.type === "StringLiteral" || node.type === "TemplateElement") {
      const value = literalValue(node); return value === undefined ? [] : [value];
    }
    if (node.type === "TemplateLiteral") {
      const quasis = astNodeArray(node.quasis), expressions = astNodeArray(node.expressions);
      return quasis.flatMap((quasi, index) => [...expressionValues(quasi), ...expressionValues(expressions[index])]);
    }
    if (node.type === "ConditionalExpression") return [...expressionValues(astNode(node.consequent)), ...expressionValues(astNode(node.alternate))];
    if (node.type === "LogicalExpression") return node.operator === "&&" ? expressionValues(astNode(node.right))
      : [...expressionValues(astNode(node.left)), ...expressionValues(astNode(node.right))];
    if (node.type === "BinaryExpression" && node.operator === "+") return [...expressionValues(astNode(node.left)), ...expressionValues(astNode(node.right))];
    if (["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "ParenthesizedExpression"].includes(node.type)) return expressionValues(astNode(node.expression));
    return [];
  };
  const emptyOutput = (node: AstNode | undefined): boolean => {
    if (node?.type === "Literal" || node?.type === "StringLiteral") return node.value === "";
    if (node?.type === "TemplateLiteral") return astNodeArray(node.expressions).length === 0
      && astNodeArray(node.quasis).every((quasi) => quasi.value !== null && typeof quasi.value === "object" && (quasi.value as Record<string, unknown>).cooked === "");
    return node?.type === "BinaryExpression" && node.operator === "+" && emptyOutput(astNode(node.left)) && emptyOutput(astNode(node.right));
  };
  const outputStarts = (node: AstNode | undefined): readonly number[] => {
    if (node === undefined) return [];
    if (node.type === "Literal" || node.type === "StringLiteral" || node.type === "TemplateElement") return expressionValues(node).map((value) => value.offset);
    if (node.type === "ConditionalExpression") return [...outputStarts(astNode(node.consequent)), ...outputStarts(astNode(node.alternate))];
    if (node.type === "LogicalExpression") return node.operator === "&&" ? outputStarts(astNode(node.right)) : [...outputStarts(astNode(node.left)), ...outputStarts(astNode(node.right))];
    if (node.type === "BinaryExpression" && node.operator === "+") return [...outputStarts(astNode(node.left)), ...(emptyOutput(astNode(node.left)) ? outputStarts(astNode(node.right)) : [])];
    if (node.type === "TemplateLiteral") {
      const quasis = astNodeArray(node.quasis), expressions = astNodeArray(node.expressions);
      for (const [index, quasi] of quasis.entries()) {
        const value = literalValue(quasi);
        if (value !== undefined && value.value.length > 0) return [value.offset];
        const expression = expressions[index];
        if (expression !== undefined && !emptyOutput(expression)) return outputStarts(expression);
      }
      return [];
    }
    if (["TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "ParenthesizedExpression"].includes(node.type)) return outputStarts(astNode(node.expression));
    return [];
  };
  const emitExpression = (node: AstNode, current: Flow, expression = astNode(node.expression)): void => {
    const values = expressionValues(expression);
    const previousWord = current.seenWord, starts = new Set(outputStarts(expression));
    const previous = [...current.lines.values()].at(-1);
    const separator = previous?.unit === `${current.unit}:${current.segment}` ? /\s+$/u.exec(previous.text)?.[0] ?? "" : "";
    // Every rendered expression occupies its original grammatical position.
    // Literal alternatives have separate units and retain any prior word.
    opaque(current, range(node).start);
    for (const value of values) {
      const continuation = previousWord || !starts.has(value.offset);
      const literal = flow(current.kind, current.inline, value.offset, continuation);
      if (continuation) {
        opaque(literal, value.offset);
        // Reuse the authored preceding gap, never a guessed runtime separator.
        if (separator !== "") emit({ value: separator, offset: value.offset, parts: [{ text: separator, offset: value.offset }] }, literal);
      }
      emit(value, literal);
    }
  };
  const attributeParts = (attribute: AstNode, tag: string): readonly LocatedValue[] => {
    if (attribute.value === true) return [];
    const { start, end } = range(attribute);
    const payload = htmlWritingAttributeRange(source, start, end);
    const entries = Array.isArray(attribute.value) ? astNodeArray(attribute.value) : [astNode(attribute.value)].filter((entry): entry is AstNode => entry !== undefined);
    return entries.flatMap((entry) => entry.type === "Text" ? [textValue(entry, tag, payload.quote)]
      : entry.type === "ExpressionTag" ? expressionValues(astNode(entry.expression)) : []);
  };
  const staticAttribute = (attribute: AstNode | undefined, tag: string): LocatedValue | undefined => {
    if (attribute === undefined || attribute.value === true) return undefined;
    const entries = Array.isArray(attribute.value) ? astNodeArray(attribute.value) : [astNode(attribute.value)].filter((entry): entry is AstNode => entry !== undefined);
    if (entries.some((entry) => entry.type !== "Text")) {
      if (entries.length !== 1 || entries[0]?.type !== "ExpressionTag") return undefined;
      const expression = astNode(entries[0].expression);
      if (expression?.type !== "Literal" && !(expression?.type === "TemplateLiteral" && astNodeArray(expression.expressions).length === 0)) return undefined;
    }
    const values = attributeParts(attribute, tag);
    if (values.length === 0) return undefined;
    return { value: values.map((value) => value.value).join(""), parts: values.flatMap((value) => value.parts), offset: values[0]!.offset };
  };
  const cssAttribute = (value: LocatedValue, offset = value.offset, property?: string): void => {
    const prefix = property === undefined ? "" : `${property}:`;
    const mapped = htmlWritingValueLineAt(value, lineAt);
    const map = (index: number): number => index - offset < prefix.length ? lineAt(offset) : mapped(value.offset + index - offset - prefix.length);
    for (const span of cssWritingSpans(path, prefix + value.value, { context: "declarationList", offset, lineAt: map })) spans.push({ ...span, decoded: true, offset });
  };
  const visitFragment = (fragment: AstNode | undefined, current: Flow, parentTag: string,
    imports: AnswerImports, owner?: AstNode, branch?: string): void => {
    if (fragment === undefined) return;
    const visible = visibleAnswerImports(imports, fragment, owner, branch);
    for (const node of astNodeArray(fragment.nodes)) {
      // Each named slot gets its own scope. Its let directives can bind the slot element's own props.
      const namedSlot = (owner?.type === "Component" || owner?.type === "SvelteComponent" || owner?.type === "SvelteSelf")
        && astNodeArray(node.attributes).some((attribute) => attribute.type === "Attribute" && attribute.name === "slot");
      visit(node, current, parentTag, namedSlot ? visibleAnswerImports(imports, undefined, node) : visible);
    }
  };
  const visit = (node: AstNode, current: Flow, parentTag: string, imports: AnswerImports): void => {
    if (node.type === "Text") { emit(textValue(node, parentTag), current); return; }
    if (node.type === "ExpressionTag") { emitExpression(node, current); return; }
    if (node.type === "Comment") {
      const { start, end } = range(node), bodyStart = start + 4;
      for (const span of extractMarkdownWriting(source.slice(bodyStart, end - 3))) spans.push({ ...span, line: lineAt(bodyStart) + span.line - 1, decoded: true,
        unit: `svelte-comment:${start}:${span.unit ?? span.line}`, offset: bodyStart });
      return;
    }
    if (typeof node.name === "string" && astNode(node.fragment) !== undefined) {
      const tag = node.name.split(".").at(-1)!.toLowerCase();
      const exclusion = writingMarkupFlow(tag, [], { kind: current.kind, inline: current.inline });
      if (exclusion.excluded === true) { if (exclusion.opaque === true) opaque(current, range(node).start); else boundary(current); return; }
      const attributes = astNodeArray(node.attributes);
      const find = (name: string): AstNode | undefined => attributes.find((entry) => entry.type === "Attribute" && String(entry.name).toLowerCase() === name);
      const inputType = staticAttribute(find("type"), tag)?.value.trim().toLowerCase() ?? "";
      for (const attribute of attributes) {
        const name = String(attribute.name ?? "").toLowerCase();
        if (node.type === "Component" && imports.get(node.name) === "component"
          && attribute.type === "Attribute" && attribute.name === "answer") {
          const evidence = answerEvidence(attribute, imports);
          if (evidence !== undefined) emitExpression(evidence, flow("prose", false, range(evidence).start), evidence);
        } else if (attribute.type === "StyleDirective") {
          const value = staticAttribute(attribute, tag);
          if (value !== undefined) cssAttribute(value, range(attribute).start, name);
        } else if (attribute.type === "Attribute" && name === "style") {
          const value = staticAttribute(attribute, tag);
          if (value !== undefined) cssAttribute(value);
        } else if (attribute.type === "Attribute" && (WRITING_MARKUP.textAttributes.has(name) || tag === "input" && name === "value" && WRITING_MARKUP.inputLabelTypes.has(inputType))) {
          const entries = Array.isArray(attribute.value) ? astNodeArray(attribute.value) : [astNode(attribute.value)].filter((entry): entry is AstNode => entry !== undefined);
          const label = flow("label", true, range(attribute).start);
          const payload = htmlWritingAttributeRange(source, range(attribute).start, range(attribute).end);
          for (const entry of entries) {
            if (entry.type === "Text") emit(textValue(entry, tag, payload.quote), label);
            else if (entry.type === "ExpressionTag") emitExpression(entry, label);
          }
        }
      }
      const roles = (staticAttribute(find("role"), tag)?.value ?? "").trim().toLowerCase().split(/\s+/u);
      const nextFlow = writingMarkupFlow(tag, roles, { kind: current.kind, inline: current.inline });
      const next = nextFlow.boundary ? flow(nextFlow.kind, nextFlow.inline, range(node).start) : current;
      if (nextFlow.boundary) boundary(current, false);
      visitFragment(astNode(node.fragment), next, tag, imports, node);
      if (nextFlow.boundary) boundary(current, false);
      return;
    }
    for (const key of ["body", "fallback", "consequent", "alternate", "pending", "then", "catch", "fragment"]) {
      const fragment = astNode(node[key]);
      if (fragment?.type !== "Fragment") continue;
      const nested = flow(current.kind, current.inline, typeof node.start === "number" ? node.start : 0, current.seenWord);
      visitFragment(fragment, nested, parentTag, imports, node, key);
    }
    boundary(current);
  };
  visitFragment(astNode(astNode(root)?.fragment), flow("prose", false, 0), "div", answerImports(path, root));
  const css = astNode(astNode(root)?.css), content = css?.content;
  if (content !== null && typeof content === "object") {
    const data = content as Record<string, unknown>;
    if (typeof data.styles !== "string" || typeof data.start !== "number" || typeof data.end !== "number" || source.slice(data.start, data.end) !== data.styles) return fail(0);
    for (const span of cssWritingSpans(path, data.styles, { offset: data.start, lineAt })) spans.push({ ...span, offset: data.start });
  }
  for (const current of flows) for (const span of current.lines.values()) if (span.unit !== undefined && activeUnits.has(span.unit)) spans.push(span);
  return spans.sort((left, right) => left.offset - right.offset || (left.sequence ?? 0) - (right.sequence ?? 0)).map(({ offset: _offset, sequence: _sequence, ...span }) => span);
}
