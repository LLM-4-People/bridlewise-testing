import { defaultTreeAdapter, html, parse, parseFragment, type DefaultTreeAdapterTypes, type ParserError, type ParserOptions } from "parse5";
import { createRequire } from "node:module";
import { posix } from "node:path";

import { extractMarkdownWriting, linkifyStreamText } from "../../../shared/markdown.ts";
import { WRITING_MARKUP, writingMarkupFlow, type WritingSpan } from "../../../shared/writing/policy.ts";
import { markdownFrontMatterRange } from "../../src/workflow/failure-owners.ts";
import { blankSourceText, sourceViewOf } from "./source-view.ts";
import { cssWritingSpans } from "./writing-css.ts";

type HtmlNode = DefaultTreeAdapterTypes.Node;
type HtmlElement = DefaultTreeAdapterTypes.Element;
export type LocatedPart = Readonly<{ text: string; offset: number; separatorBefore?: string }>;
export type LocatedValue = Readonly<{ value: string; parts: readonly LocatedPart[]; offset: number }>;
type PendingSpan = { -readonly [Key in keyof WritingSpan]: WritingSpan[Key] } & { offset: number; sequence?: number };
type TextGroup = { kind: "prose" | "label"; inline: boolean; baseInline: boolean; unit: string; seenWord: boolean; segment: number; chunk: number; lines: Map<string, PendingSpan> };
type TemplateDirective = Extract<WritingTemplateRange, { kind: "tag" }>;
type AttributeEntry = Readonly<{ attribute: HtmlElement["attrs"][number]; startOffset: number; endOffset: number; chain?: number; arm?: number }>;
export type WritingTemplateRange =
  | Readonly<{ kind: "output"; start: number; end: number; directive: string }>
  | Readonly<{ kind: "tag"; start: number; end: number; tagName: string; directive: string }>
  | Readonly<{ kind: "literal"; start: number; end: number; tagName: "raw" | "comment" }>;

// The existing JavaScript site owner supplies scope; this adapter does not
// duplicate its root or front matter implementation.
const requireSite = createRequire(import.meta.url);
const siteScope = requireSite("../../../scripts/floor/site-pages.mjs") as Readonly<{
  DOCS_ROOT: string;
  hasFrontMatter(source: string): boolean;
}>;

/** Call with the original full source before a bridge blanks front matter. */
export function isWritingTemplateSource(path: string, source: string): boolean {
  const relative = posix.normalize(path);
  if (!relative.startsWith(`${siteScope.DOCS_ROOT}/`)) return false;
  const within = posix.relative(siteScope.DOCS_ROOT, relative);
  return within.startsWith("_includes/") || within.startsWith("_layouts/") || siteScope.hasFrontMatter(source);
}

/** Blank Liquid code, preserving every source offset and physical newline. */
export function maskWritingTemplates(source: string, onRange?: (token: WritingTemplateRange) => void): string {
  const masked = source.split("");
  const lineAt = sourceViewOf(source, "writing-template.html").lineAt;
  const fail = (offset: number): never => { throw new SyntaxError(`Unclosed Liquid writing template at line ${lineAt(offset)}`); };
  const blank = (start: number, end: number): void => {
    for (let offset = start; offset < end; offset += 1) if (source[offset] !== "\n" && source[offset] !== "\r") masked[offset] = " ";
  };
  const token = (start: number): Readonly<{ end: number; directive: string }> => {
    const close = source.startsWith("{{", start) ? "}}" : "%}";
    let quote: string | null = null;
    for (let offset = start + 2; offset < source.length; offset += 1) {
      const character = source[offset]!;
      if (quote !== null) {
        if (character === "\\") offset += 1;
        else if (character === quote) quote = null;
      } else if (character === "\"" || character === "'") quote = character;
      else if (source.startsWith(close, offset)) {
        return { end: offset + 2, directive: source.slice(start + 2, offset).trim().replace(/^-|-$/gu, "").trim() };
      }
    }
    return fail(start);
  };
  let rawStart: number | null = null;
  let commentStart: number | null = null;
  let bodyStart = 0;
  for (let offset = 0; offset < source.length;) {
    if (rawStart !== null || commentStart !== null) {
      // Raw/comment bodies do not interpret nested Liquid openers. Only the
      // matching block terminator can resume normal expression recognition.
      const closing = rawStart !== null ? /\{%-?\s*endraw\s*-?%\}/gu : /\{%-?\s*endcomment\s*-?%\}/gu;
      closing.lastIndex = offset;
      const next = closing.exec(source);
      if (next === null) return fail(rawStart ?? commentStart!);
      const end = next.index + next[0].length;
      const tagName = rawStart !== null ? "raw" : "comment";
      onRange?.({ kind: "literal", start: bodyStart, end: next.index, tagName });
      const ending = token(next.index);
      onRange?.({ kind: "tag", start: next.index, end, tagName: `end${tagName}`, directive: ending.directive });
      if (rawStart !== null) { blank(next.index, end); rawStart = null; }
      else { blank(commentStart!, end); commentStart = null; }
      offset = end;
      continue;
    }
    if (!source.startsWith("{{", offset) && !source.startsWith("{%", offset)) { offset += 1; continue; }
    const next = token(offset);
    if (source.startsWith("{%", offset)) onRange?.({ kind: "tag", start: offset, end: next.end, tagName: next.directive.split(/\s/u)[0] ?? "", directive: next.directive });
    else onRange?.({ kind: "output", start: offset, end: next.end, directive: next.directive });
    blank(offset, next.end);
    if (source.startsWith("{%", offset) && next.directive === "raw") { rawStart = offset; bodyStart = next.end; }
    else if (source.startsWith("{%", offset) && next.directive === "comment") { commentStart = offset; bodyStart = next.end; }
    offset = next.end;
  }
  if (rawStart !== null || commentStart !== null) fail(rawStart ?? commentStart!);
  return masked.join("");
}

/** Source ranges from the same scanner; raw/comment bodies contain no nested tokens. */
export function writingTemplateRanges(source: string): readonly WritingTemplateRange[] {
  const ranges: WritingTemplateRange[] = [];
  maskWritingTemplates(source, (range) => { ranges.push(range); });
  return ranges;
}

function isElement(node: HtmlNode): node is HtmlElement { return "tagName" in node; }
function children(node: HtmlNode): readonly HtmlNode[] { return "childNodes" in node ? node.childNodes : []; }
function descendantsText(node: HtmlNode): string {
  if (node.nodeName === "#text") return (node as DefaultTreeAdapterTypes.TextNode).value;
  return children(node).map(descendantsText).join("");
}

/** Physical source lines, rather than newlines introduced by character references. */
export function writingPhysicalParts(source: string, start: number, end: number): readonly LocatedPart[] {
  const parts: LocatedPart[] = [];
  let cursor = start;
  const range = source.slice(start, end);
  for (const newline of range.matchAll(/\r\n|[\r\n]/gu)) {
    const boundary = start + newline.index;
    parts.push({ text: source.slice(cursor, boundary), offset: cursor });
    cursor = boundary + newline[0].length;
  }
  parts.push({ text: source.slice(cursor, end), offset: cursor });
  return parts;
}

function parseOptions(onError: (error: ParserError) => void): ParserOptions<DefaultTreeAdapterTypes.DefaultTreeAdapterMap> {
  return { sourceCodeLocationInfo: true, scriptingEnabled: false, onParseError: onError };
}

/** Locate a value only inside an attribute range already admitted by a parser. */
export function htmlWritingAttributeRange(source: string, startOffset: number, endOffset: number): Readonly<{ start: number; end: number; quote: string }> {
  const raw = source.slice(startOffset, endOffset);
  const equals = raw.indexOf("=");
  if (equals === -1) return { start: endOffset, end: endOffset, quote: "" };
  let start = startOffset + equals + 1;
  while (/[\t\n\f\r ]/u.test(source[start] ?? "")) start += 1;
  const quote = source[start] === "\"" || source[start] === "'" ? source[start++]! : "";
  return { start, end: endOffset - (quote === "" ? 0 : 1), quote };
}

/**
 * One HTML semantic-to-physical mapping owner for HTML and Svelte AST text.
 * The supplied expected value comes from the admitting parser, never a decoder
 * approximation. Entity newlines stay inside their physical source part.
 */
export function decodedHtmlWritingValue(
  path: string,
  source: string,
  start: number,
  end: number,
  expected: string,
  options: Readonly<{ context?: HtmlElement | null; contextTag?: string; attributeQuote?: string; normalizeNewlines?: boolean; lineAt?: (offset: number) => number; decodePart?: (raw: string, offset: number) => string }> = {},
): LocatedValue {
  // The document parser can retain whitespace that a fragment parser would discard.
  if (source.slice(start, end) === expected) {
    return {value: expected, parts: writingPhysicalParts(source, start, end), offset: start};
  }
  const view = options.lineAt === undefined ? sourceViewOf(source, path) : null;
  const lineAt = options.lineAt ?? ((offset: number) => view!.lineAt(offset));
  const fail = (offset: number): never => { throw new SyntaxError(`${path}:${lineAt(offset)}: HTML writing source range is not representable`); };
  const context = options.context ?? (options.contextTag === undefined ? null : defaultTreeAdapter.createElement(options.contextTag, html.NS.HTML, []));
  const parts = writingPhysicalParts(source, start, end).map((part): LocatedPart => {
    if (options.decodePart !== undefined) return { text: options.decodePart(part.text, part.offset), offset: part.offset };
    let error: ParserError | undefined;
    const onError = (next: ParserError): void => { error ??= next; };
    let text: string;
    if (options.attributeQuote !== undefined) {
      const quote = options.attributeQuote;
      const fragment = parseFragment(`<span data-writing-value=${quote}${part.text}${quote}></span>`, parseOptions(onError));
      const owner = fragment.childNodes.find(isElement);
      const value = owner?.attrs.find((entry) => entry.name === "data-writing-value")?.value;
      if (error !== undefined || value === undefined) return fail(part.offset);
      text = value;
    } else {
      const fragment = parseFragment(context, part.text, parseOptions(onError));
      if (error !== undefined) return fail(part.offset);
      text = descendantsText(fragment);
    }
    return { text, offset: part.offset };
  });
  const value = parts.map((part) => part.text).join("\n");
  const comparable = (text: string): string => options.normalizeNewlines === true ? text.replace(/\r\n?/gu, "\n") : text;
  if (comparable(value) !== comparable(expected)) return fail(start);
  return { value, parts, offset: start };
}

/** CSS receives semantic values while findings keep the original source lines. */
export function htmlWritingValueLineAt(value: LocatedValue, lineAt: (offset: number) => number): (offset: number) => number {
  let decodedOffset = 0;
  const mapping = value.parts.map((part, index) => {
    if (index > 0) decodedOffset += (part.separatorBefore ?? "\n").length;
    const entry = { start: decodedOffset, line: lineAt(part.offset) };
    decodedOffset += part.text.length;
    return entry;
  });
  return (offset: number): number => {
    const index = offset - value.offset;
    for (let cursor = mapping.length - 1; cursor >= 0; cursor -= 1) if (index >= mapping[cursor]!.start) return mapping[cursor]!.line;
    return lineAt(value.offset);
  };
}

function nativeAttributes(element: HtmlElement): readonly AttributeEntry[] {
  return element.attrs.flatMap((attribute): AttributeEntry[] => {
    const key = attribute.prefix === undefined ? attribute.name : `${attribute.prefix}:${attribute.name}`;
    const location = element.sourceCodeLocation?.attrs?.[key];
    return location === undefined ? [] : [{ attribute, startOffset: location.startOffset, endOffset: location.endOffset }];
  });
}

/** Prove only simple, mutually exclusive Liquid arms inside one native start tag. */
function conditionalAttributes(
  path: string, source: string, tree: HtmlNode, directives: readonly TemplateDirective[], errors: readonly ParserError[], lineAt: (offset: number) => number,
): Readonly<{ attributes: ReadonlyMap<HtmlElement, readonly AttributeEntry[]>; allowed: ReadonlySet<ParserError> }> {
  type Arm = { start: number; end: number };
  type Conditional = { start: number; end: number; simple: boolean; seenElse: boolean; arms: Arm[] };
  const stack: Conditional[] = [], completed: Conditional[] = [];
  for (const token of directives) {
    const command = token.directive.split(/\s/u)[0];
    if (command === "if") {
      for (const open of stack) open.simple = false;
      stack.push({ start: token.start, end: token.end, simple: token.directive.length > 2, seenElse: false, arms: [{ start: token.end, end: token.end }] });
    } else if (command === "elsif" || command === "else") {
      const open = stack.at(-1);
      if (open === undefined) continue;
      open.arms.at(-1)!.end = token.start;
      if (open.seenElse || command === "elsif" && token.directive.length <= 5 || command === "else" && token.directive !== "else") open.simple = false;
      if (command === "else") open.seenElse = true;
      open.arms.push({ start: token.end, end: token.end });
    } else if (command === "endif") {
      const open = stack.pop();
      if (open === undefined) continue;
      open.arms.at(-1)!.end = token.start; open.end = token.end;
      if (token.directive !== "endif") open.simple = false;
      completed.push(open);
    } else for (const open of stack) open.simple = false;
  }
  const elements: HtmlElement[] = [];
  const collect = (node: HtmlNode): void => {
    if (isElement(node) && node.sourceCodeLocation?.startTag !== undefined) elements.push(node);
    for (const child of children(node)) collect(child);
    if (isElement(node) && node.tagName === "template" && "content" in node) collect(node.content as DefaultTreeAdapterTypes.DocumentFragment);
  };
  collect(tree);
  const attributes = new Map<HtmlElement, readonly AttributeEntry[]>(), allowed = new Set<ParserError>();
  const unsupported = (offset: number): never => { throw new SyntaxError(`${path}:${lineAt(offset)}: HTML writing conditional attributes are unsupported`); };
  for (const element of elements) {
    const tag = element.sourceCodeLocation!.startTag!;
    const duplicates = errors.filter((error) => error.code === "duplicate-attribute" && error.startOffset >= tag.startOffset && error.startOffset < tag.endOffset);
    const inputValue = element.tagName === "input" && element.attrs.some((attribute) => attribute.name === "value");
    if (duplicates.length === 0 && !inputValue) continue;
    const chains = completed.filter((chain) => chain.start >= tag.startOffset && chain.end <= tag.endOffset);
    if (chains.length === 0) continue;
    const entries: AttributeEntry[] = [];
    for (const chain of chains) {
      if (!chain.simple || element.namespaceURI !== html.NS.HTML) return unsupported(chain.start);
      for (const [arm, body] of chain.arms.entries()) {
        const prefix = "<writing-attributes ", contents = source.slice(body.start, body.end);
        const armErrors: ParserError[] = [];
        const fragment = parseFragment(`${prefix}${contents}></writing-attributes>`, parseOptions((error) => { armErrors.push(error); }));
        const owner = fragment.childNodes[0];
        if (armErrors.length > 0 || fragment.childNodes.length !== 1 || owner === undefined || !isElement(owner)
          || owner.tagName !== "writing-attributes" || owner.childNodes.length !== 0
          || owner.sourceCodeLocation?.startTag?.endOffset !== prefix.length + contents.length + 1) return unsupported(body.start);
        for (const attribute of owner.attrs) {
          if (attribute.prefix !== undefined || attribute.namespace !== undefined || attribute.name.includes(":")) return unsupported(body.start);
          const location = owner.sourceCodeLocation?.attrs?.[attribute.name];
          if (location === undefined) return unsupported(body.start);
          entries.push({ attribute, startOffset: body.start + location.startOffset - prefix.length,
            endOffset: body.start + location.endOffset - prefix.length, chain: chain.start, arm });
        }
      }
    }
    const native = nativeAttributes(element);
    const all = native.map((entry) => entries.find((candidate) => candidate.startOffset === entry.startOffset && candidate.attribute.name === entry.attribute.name) ?? entry);
    for (const entry of entries) if (!all.some((existing) => existing.startOffset === entry.startOffset && existing.attribute.name === entry.attribute.name)) all.push(entry);
    all.sort((left, right) => left.startOffset - right.startOffset);
    attributes.set(element, all);
    for (const error of duplicates) {
      const duplicate = entries.find((entry) => error.startOffset >= entry.startOffset && error.startOffset <= entry.endOffset);
      const first = duplicate === undefined ? undefined : native.find((entry) => entry.attribute.name === duplicate.attribute.name);
      const origin = first === undefined ? undefined : entries.find((entry) => entry.startOffset === first.startOffset && entry.attribute.name === first.attribute.name);
      if (duplicate !== undefined && origin !== undefined && duplicate.chain === origin.chain && duplicate.arm !== origin.arm) allowed.add(error);
    }
  }
  return { attributes, allowed };
}

/** Parse source as a document only when it has an authored document root. */
function sourceTree(path: string, source: string, lineAt: (offset: number) => number, directives: readonly TemplateDirective[]): Readonly<{ tree: HtmlNode; attributes: ReadonlyMap<HtmlElement, readonly AttributeEntry[]> }> {
  const errors: ParserError[] = [];
  const onError = (error: ParserError): void => { errors.push(error); };
  const document = parse(source, parseOptions(onError));
  const authoredDocument = document.childNodes.some((node) => node.nodeName === "#documentType"
    || isElement(node) && node.tagName === "html" && node.sourceCodeLocation !== null && node.sourceCodeLocation !== undefined);
  let tree: HtmlNode = document;
  if (!authoredDocument) {
    errors.length = 0;
    tree = parseFragment(source, parseOptions(onError));
  }
  const proof = conditionalAttributes(path, source, tree, directives, errors, lineAt);
  const refused = errors.find((error) => !proof.allowed.has(error));
  if (refused !== undefined) throw new SyntaxError(`${path}:${lineAt(refused.startOffset)}: HTML writing parse failed (${refused.code})`);
  return { tree, attributes: proof.attributes };
}

/** Extract authored HTML text through parse5, retaining source-owned locations. */
export function htmlWritingSpans(path: string, source: string, options: Readonly<{ templates?: boolean }> = {}): readonly WritingSpan[] {
  const directives: TemplateDirective[] = [];
  const templates = options.templates ?? isWritingTemplateSource(path, source);
  const svg = /\.svg$/iu.test(path);
  // Jekyll front matter and an XML declaration are document metadata.
  let markup = source;
  if (svg) {
    markup = markup.replaceAll("\r\n", "\n");
    const front = templates ? markdownFrontMatterRange(markup + "\n") : null;
    if (front !== null) markup = blankSourceText(markup.slice(0, front.body)) + markup.slice(front.body);
    markup = markup.replace(/^(?:\uFEFF)?<\?xml\s[^?]*\?>/u, blankSourceText);
  }
  const view = sourceViewOf(markup, path);
  const lineAt = (offset: number): number => view.lineAt(offset);
  let hasTemplateOutput = false;
  const masked = templates ? maskWritingTemplates(markup, token => {
    if (token.kind === "tag") directives.push(token);
    if (token.kind === "output") hasTemplateOutput = true;
  }) : markup;
  const { tree, attributes: alternatives } = sourceTree(path, masked, lineAt, directives);
  if (svg) {
    const siblings = children(tree);
    const roots = siblings.filter(isElement);
    const strayText = siblings.some(node => defaultTreeAdapter.isTextNode(node) && /[^\t\n\r ]/u.test(node.value));
    if (strayText) throw new SyntaxError(path + ": Unexpected text outside the standalone SVG root");
    const includeOnly = masked.trim() === "" && !hasTemplateOutput && directives.length > 0
      && directives.every(token => token.tagName === "include" || token.tagName === "include_relative");
    if (!includeOnly && (roots.length !== 1 || roots[0]!.namespaceURI !== html.NS.SVG || roots[0]!.tagName !== "svg")) {
      throw new SyntaxError(path + ": Unsupported standalone SVG root");
    }
  }
  const spans: PendingSpan[] = [];
  const activeUnits = new Set<string>();
  let sequence = 0;
  const groups: TextGroup[] = [];
  const group = (kind: TextGroup["kind"], inline = true): TextGroup => {
    const next: TextGroup = { kind, inline, baseInline: inline, unit: `html:${groups.length}`, seenWord: false, segment: 0, chunk: 0, lines: new Map() };
    groups.push(next);
    return next;
  };
  const boundary = (current: TextGroup, continuation = false): void => { current.segment += 1; current.seenWord = continuation; current.inline = current.baseInline; };
  const failRange = (offset: number): never => { throw new SyntaxError(`${path}:${lineAt(offset)}: HTML writing source range is not representable`); };
  const textValue = (node: DefaultTreeAdapterTypes.TextNode): LocatedValue => {
    const location = node.sourceCodeLocation;
    if (location === null || location === undefined) return failRange(0);
    const context = node.parentNode !== null && isElement(node.parentNode) ? node.parentNode : null;
    return decodedHtmlWritingValue(path, masked, location.startOffset, location.endOffset, node.value, { context, lineAt });
  };
  const attributeValue = (entry: AttributeEntry): LocatedValue => {
    const { attribute } = entry;
    const range = htmlWritingAttributeRange(masked, entry.startOffset, entry.endOffset);
    if (range.start === range.end && attribute.value === "") return { value: "", parts: [], offset: range.start };
    return decodedHtmlWritingValue(path, masked, range.start, range.end, attribute.value, { attributeQuote: range.quote, lineAt });
  };
  const opaque = (current: TextGroup, offset: number): void => {
    const unit = `${current.unit}:${current.segment}`;
    spans.push({ line: lineAt(offset), text: "", kind: current.kind, unit, opaque: true, decoded: true, offset, sequence: sequence++ });
    activeUnits.add(unit); current.chunk += 1; current.seenWord = true; current.inline = true;
  };
  const emit = (value: LocatedValue, current: TextGroup): void => {
    for (const [partIndex, part] of value.parts.entries()) {
      const fragments = linkifyStreamText(part.text);
      const prefix = partIndex > 0 ? part.separatorBefore ?? "\n" : "";
      const chunks = prefix === "" ? fragments : [{ kind: "text" as const, text: prefix }, ...fragments];
      for (const fragment of chunks) {
      if (fragment.kind !== "text") { opaque(current, part.offset); continue; }
      const text = fragment.text;
      if (text.length === 0) continue;
      const hasWord = /\p{L}/u.test(text);
      const unit = `${current.unit}:${current.segment}`;
      const key = `${current.segment}:${current.chunk}:${lineAt(part.offset)}`;
      const previous = current.lines.get(key);
      if (previous !== undefined) {
        previous.text += text;
        if (hasWord && !current.seenWord) previous.sentenceStart = true;
      }
      else current.lines.set(key, { line: lineAt(part.offset), text, kind: current.kind, decoded: true,
        unit, ...(hasWord && !current.seenWord ? { sentenceStart: true as const } : {}), offset: part.offset, sequence: sequence++ });
      if (hasWord) { activeUnits.add(unit); current.seenWord = true; current.inline = true; }
      }
    }
  };
  const styleAttribute = (value: LocatedValue): void => {
    for (const span of cssWritingSpans(path, value.value, { context: "declarationList", offset: value.offset, lineAt: htmlWritingValueLineAt(value, lineAt) })) spans.push({ ...span, decoded: true, offset: value.offset });
  };
  const walk = (node: HtmlNode, current: TextGroup, svgText = false): void => {
    if (node.nodeName === "#text") {
      if (!svg || svgText) emit(textValue(node as DefaultTreeAdapterTypes.TextNode), current);
      return;
    }
    if (node.nodeName === "#comment") {
      if (svg) return;
      const location = node.sourceCodeLocation;
      if (location === null || location === undefined) return failRange(0);
      const start = location.startOffset + 4;
      const body = masked.slice(start, location.endOffset - 3);
      for (const span of extractMarkdownWriting(body)) spans.push({ ...span, line: lineAt(start) + span.line - 1, decoded: true,
        unit: `html-comment:${start}:${span.unit ?? span.line}`, offset: start });
      return;
    }
    if (!isElement(node)) { for (const child of children(node)) walk(child, current); return; }
    const tag = node.tagName.toLowerCase();
    if (svg) {
      if (["metadata", "foreignobject", "script", "style"].includes(tag)) return;
      const namespace = node.attrs.find(attribute => attribute.name === "xmlns" && !attribute.prefix);
      if (node.namespaceURI !== html.NS.SVG || tag.includes(":") || namespace && namespace.value !== html.NS.SVG) {
        throw new SyntaxError(path + ": Unsupported standalone SVG namespace");
      }
    }
    if (tag === "style") {
      const location = node.sourceCodeLocation;
      if (location?.startTag === undefined) return failRange(0);
      const start = location.startTag.endOffset;
      const end = location.endTag?.startOffset ?? location.endOffset;
      for (const span of cssWritingSpans(path, masked.slice(start, end), { offset: start, lineAt })) spans.push({ ...span, offset: start });
      boundary(current, true);
      return;
    }
    const exclusion = writingMarkupFlow(tag, [], { kind: current.kind, inline: current.inline });
    if (exclusion.excluded === true) { if (exclusion.opaque === true) opaque(current, node.sourceCodeLocation?.startOffset ?? 0); else boundary(current, true); return; }
    const attributes = alternatives.get(node) ?? nativeAttributes(node);
    for (const entry of attributes) {
      const { attribute } = entry;
      const name = attribute.name.toLowerCase();
      if (svg && !name.startsWith("aria-")) continue;
      if (name === "style") { styleAttribute(attributeValue(entry)); continue; }
      const inputLabel = tag === "input" && name === "value" && attributes.some((candidate) =>
        candidate.attribute.name === "type" && WRITING_MARKUP.inputLabelTypes.has(candidate.attribute.value.trim().toLowerCase())
        && (candidate.chain === undefined || candidate.chain !== entry.chain || candidate.arm === entry.arm));
      if (WRITING_MARKUP.textAttributes.has(name) || inputLabel) emit(attributeValue(entry), group("label"));
    }
    if (svg) {
      const owner = tag === "title" || tag === "text" ? group("label") : tag === "desc" ? group("prose") : undefined;
      const inline = svgText && (tag === "tspan" || tag === "textpath" || tag === "a");
      for (const child of children(node)) walk(child, owner ?? current, owner !== undefined || inline);
      return;
    }
    const roles = attributes.filter((entry) => entry.attribute.name === "role").flatMap((entry) => entry.attribute.value.trim().toLowerCase().split(/\s+/u));
    const flow = writingMarkupFlow(tag, roles, { kind: current.kind, inline: current.inline });
    const separate = flow.boundary;
    const next = separate ? group(flow.kind, flow.inline) : current;
    if (separate) boundary(current);
    if (tag === "br") boundary(next, true);
    for (const child of children(node)) walk(child, next);
    if (tag === "template" && "content" in node) walk(node.content as DefaultTreeAdapterTypes.DocumentFragment, next);
    if (separate) boundary(current);
  };
  walk(tree, group("prose", false));
  for (const current of groups) for (const span of current.lines.values()) if (span.unit !== undefined && activeUnits.has(span.unit)) spans.push(span);
  return spans.sort((left, right) => left.offset - right.offset || (left.sequence ?? 0) - (right.sequence ?? 0))
    .map(({ offset: _offset, sequence: _sequence, ...span }) => span);
}
