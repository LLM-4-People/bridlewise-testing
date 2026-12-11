import { createRequire } from "node:module";

import { extractMarkdownWriting } from "../../../shared/markdown.ts";
import { WRITING_CASE_TRANSFORMS, type WritingSpan } from "../../../shared/writing/policy.ts";
import { HarnessError, InputError } from "../../src/kernel/errors.ts";
import { sourceViewOf } from "./source-view.ts";

type CssLocation = Readonly<{ start: Readonly<{ offset: number }>; end: Readonly<{ offset: number }> }>;
type CssList = Readonly<{ toArray(): readonly CssNode[] }>;
type CssNode = Readonly<{
  type: string;
  loc: CssLocation | null;
  children?: CssList;
  prelude?: CssNode;
  name?: string;
  property?: string;
  value?: CssNode | string;
}>;
type CssWalkContext = Readonly<{ rule: CssNode | null; skip: symbol }>;
type CssVisitor = (this: CssWalkContext, node: CssNode) => void | symbol;
type CssTreeApi = Readonly<{
  parse(source: string, options: Readonly<{
    positions: true;
    context: "stylesheet" | "declarationList" | "value";
    offset: number;
    parseCustomProperty: boolean;
    onComment(value: string, location: CssLocation): void;
    onParseError(error: SyntaxError & { offset?: number }): never;
  }>): CssNode;
  walk(root: CssNode, visitor: CssVisitor): void;
  tokenize(source: string, visitor: (type: number, start: number, end: number) => void): void;
  tokenTypes: Readonly<{
    Function: number;
    LeftCurlyBracket: number;
    RightCurlyBracket: number;
    LeftSquareBracket: number;
    RightSquareBracket: number;
    LeftParenthesis: number;
    RightParenthesis: number;
    BadString: number;
    BadUrl: number;
  }>;
  ident: Readonly<{ decode(value: string): string }>;
  string: Readonly<{ decode(value: string): string }>;
  lexer: Readonly<{ matchType(name: string, node: CssNode): Readonly<{ matched: unknown | null }> }>;
}>;
type CssEscapesApi = Readonly<{
  isValidEscape(first: number, second: number): boolean;
  isNewline(code: number): boolean;
  getNewlineLength(source: string, offset: number, code: number): number;
  consumeEscaped(source: string, offset: number): number;
}>;

// The site's existing CSS guard and this adapter use the declared root dependency.
const requireCss = createRequire(import.meta.url);
const cssTree = requireCss("css-tree") as CssTreeApi;
const cssEscapes = requireCss("css-tree/tokenizer") as CssEscapesApi;

export type CssWritingOptions = Readonly<{
  context?: "stylesheet" | "declarationList";
  /** Absolute fragment offset when lineAt belongs to the complete host source. */
  offset?: number;
  lineAt?: (offset: number) => number;
}>;

function location(node: CssNode): CssLocation {
  if (node.loc === null) throw new HarnessError("The CSS parser omitted a requested source location", "writing_css_location_missing");
  return node.loc;
}

function cssName(value: string): string {
  return cssTree.ident.decode(value).toLowerCase();
}

type CssStringPart = Readonly<{ text: string; line: number; offset: number }>;

/** Map a parser-owned string through its tokenizer's escape widths and decoder. */
function cssStringParts(node: CssNode, source: string, lineAt: (offset: number) => number): readonly CssStringPart[] {
  const start = location(node).start.offset;
  const raw = source.slice(start, location(node).end.offset);
  const quote = raw[0]!;
  const end = raw.length - 1;
  const parts: Array<{ chunks: string[]; line: number; offset: number }> = [];
  for (let at = 1; at < end;) {
    let next = at + 1;
    if (raw.charCodeAt(at) === 0x5c) {
      const code = raw.charCodeAt(at + 1);
      if (cssEscapes.isValidEscape(0x5c, code)) next = cssEscapes.consumeEscaped(raw, at);
      else if (cssEscapes.isNewline(code)) next = at + 1 + cssEscapes.getNewlineLength(raw, at + 1, code);
      else throw new HarnessError("The parsed CSS string has an incomplete escape", "writing_css_mapping_failed");
    }
    const text = cssTree.string.decode(quote + raw.slice(at, next) + quote);
    if (text.length > 0) {
      const offset = start + at;
      const line = lineAt(offset);
      const previous = parts.at(-1);
      if (previous?.line === line) previous.chunks.push(text);
      else parts.push({ chunks: [text], line, offset });
    }
    at = next;
  }
  const decoded = parts.map((part) => ({ text: part.chunks.join(""), line: part.line, offset: part.offset }));
  if (decoded.map((part) => part.text).join("") !== node.value) {
    throw new HarnessError("The CSS source projection differs from its parsed string", "writing_css_mapping_failed");
  }
  return decoded.length > 0 ? decoded : [{ text: "", line: lineAt(start), offset: start }];
}

/** Adjacent content strings form one rendered phrase; an operator or function ends the run. */
function contentStringUnits(value: CssNode, baseOffset: number): ReadonlyMap<CssNode, string> {
  const units = new Map<CssNode, string>();
  cssTree.walk(value, function (node) {
    const children = node.children?.toArray();
    if (children === undefined) return;
    let run: CssNode[] = [];
    const flush = (): void => {
      if (run.length > 1) {
        const unit = `css-content:${baseOffset + location(run[0]!).start.offset}`;
        for (const part of run) units.set(part, unit);
      }
      run = [];
    };
    for (const child of children) {
      if (child.type === "String") run.push(child);
      else if (child.type !== "WhiteSpace") flush();
    }
    flush();
  });
  return units;
}

/** The selector's subject, rather than a first-letter mention inside :not()/an ancestor. */
function firstLetterSubject(selector: CssNode): boolean {
  if (selector.type !== "Selector") return false;
  const parts = selector.children?.toArray() ?? [];
  let start = 0;
  for (const [index, part] of parts.entries()) if (part.type === "Combinator") start = index + 1;
  return parts.slice(start).some((part) =>
    (part.type === "PseudoElementSelector" || part.type === "PseudoClassSelector")
      && cssName(part.name ?? "") === "first-letter");
}

function firstLetterOnly(rule: CssNode): boolean {
  if (rule.prelude?.type !== "SelectorList") return false;
  const selectors = rule.prelude.children?.toArray() ?? [];
  return selectors.length > 0 && selectors.every(firstLetterSubject);
}

/** Remove an established block-comment margin before using Markdown's grammar. */
function commentMarkdownSource(text: string): string {
  const lines = text.split("\n");
  const margin = /^[ \t]*\*(?:[ \t]|(?=\r?$))/u;
  let hasLead = false;
  for (const line of lines) {
    if (margin.test(line)) return lines.map((part) => part.replace(margin, "")).join("\n");
    // A blank after an undecorated lead leaves later stars to Markdown's list grammar.
    if (line.trim() === "") {
      if (hasLead) return text;
    } else hasLead = true;
  }
  return text;
}

/**
 * Extract authored writing from CSS syntax without resolving custom properties or the cascade.
 * Font-variant shaping is outside this extractor's case-transform coverage.
 * Comments use the shared Markdown collector; only content strings are rendered labels.
 * Fragment callers supply the complete source's lineAt together with its offset.
 */
export function cssWritingSpans(path: string, source: string, options: CssWritingOptions = {}): readonly WritingSpan[] {
  const baseOffset = options.offset ?? 0;
  if (!Number.isSafeInteger(baseOffset) || baseOffset < 0 || (baseOffset !== 0 && options.lineAt === undefined)) {
    throw new InputError("A CSS fragment offset requires the complete source's line mapper", "writing_css_offset_invalid");
  }
  const view = sourceViewOf(source, path);
  const physicalLine = options.lineAt === undefined
    ? (offset: number): number => view.lineAt(offset)
    : (offset: number): number => options.lineAt!(baseOffset + offset);
  const refuse = (offset: number, reason: string): never => {
    throw new InputError(
      `Cannot extract CSS writing at ${path}:${physicalLine(offset)}: ${reason.slice(0, 160)}`,
      "writing_css_parse_failed",
    );
  };

  // The CSS parser repairs open blocks at the end of input. Check its token
  // boundaries as well so incomplete blocks produce a diagnostic.
  const tokens = cssTree.tokenTypes;
  const expectedClose: Array<Readonly<{ type: number; offset: number }>> = [];
  cssTree.tokenize(source, (type, start) => {
    let closing: number | undefined;
    if (type === tokens.LeftCurlyBracket) closing = tokens.RightCurlyBracket;
    else if (type === tokens.LeftSquareBracket) closing = tokens.RightSquareBracket;
    else if (type === tokens.LeftParenthesis || type === tokens.Function) closing = tokens.RightParenthesis;
    if (closing !== undefined) expectedClose.push({ type: closing, offset: start });
    else if (type === tokens.RightCurlyBracket || type === tokens.RightSquareBracket || type === tokens.RightParenthesis) {
      if (expectedClose.pop()?.type !== type) refuse(start, "A CSS delimiter closes no matching opener");
    } else if (type === tokens.BadString || type === tokens.BadUrl) refuse(start, "A CSS string or URL is malformed");
  });
  if (expectedClose.length > 0) refuse(expectedClose.at(-1)!.offset, "A CSS delimiter has no closing token");

  const parseCss = (
    text: string,
    context: "stylesheet" | "declarationList" | "value",
    offset = 0,
    onComment: (value: string, location: CssLocation) => void = () => {},
  ): CssNode => {
    try {
      return cssTree.parse(text, {
        positions: true,
        context,
        offset,
        parseCustomProperty: context === "value",
        onComment,
        onParseError(error) { return refuse(error.offset ?? offset, error.message); },
      });
    } catch (error) {
      if (error instanceof SyntaxError) return refuse(typeof (error as { offset?: unknown }).offset === "number" ? (error as SyntaxError & { offset: number }).offset : offset, error.message);
      throw error;
    }
  };
  const comments: Array<Readonly<{ text: string; offset: number }>> = [];
  const context = options.context ?? "stylesheet";
  const ast = parseCss(source, context, 0, (value, at) => {
    if (source.slice(at.end.offset - 2, at.end.offset) !== "*/") refuse(at.start.offset, "A CSS comment has no closing token");
    comments.push({ text: value, offset: at.start.offset });
  });

  const spans: Array<WritingSpan & { offset: number }> = [];
  for (const comment of comments) {
    const bodyStart = comment.offset + 2;
    const lineOffsets = [bodyStart];
    for (let newline = comment.text.indexOf("\n"); newline !== -1; newline = comment.text.indexOf("\n", newline + 1)) {
      lineOffsets.push(bodyStart + newline + 1);
    }
    for (const [index, span] of extractMarkdownWriting(commentMarkdownSource(comment.text)).entries()) {
      const at = lineOffsets[span.line - 1];
      if (at === undefined) throw new HarnessError("The Markdown comment line has no original CSS position", "writing_css_mapping_failed");
      spans.push({
        ...span,
        line: physicalLine(at),
        unit: `css-comment:${baseOffset + comment.offset}:${span.unit ?? `span:${index}`}`,
        offset: comment.offset,
      });
    }
  }
  cssTree.walk(ast, function (node) {
    if (node.type !== "Declaration" || node.property === undefined) return;
    const property = cssName(node.property);
    if (property.startsWith("--") || typeof node.value !== "object" || node.value === null) return;
    if (property !== "content" && property !== "text-transform") return;
    let value = node.value;
    let hasRawValue = false;
    cssTree.walk(value, function (part) { if (part.type === "Raw") hasRawValue = true; });
    if (hasRawValue) {
      // The parser keeps custom property fallbacks as raw tokens by default.
      // Parse the presentation value to inspect its fallback.
      const at = location(value);
      value = parseCss(source.slice(at.start.offset, at.end.offset), "value", at.start.offset);
    }
    if (property === "content") {
      const units = contentStringUnits(value, baseOffset);
      cssTree.walk(value, function (part) {
        if (part.type === "Function" && (cssTree.lexer.matchType("image", part).matched !== null
          || cssTree.lexer.matchType("url", part).matched !== null)) return this.skip;
        if (part.type !== "String" || typeof part.value !== "string") return undefined;
        const start = location(part).start.offset;
        const parts = cssStringParts(part, source, physicalLine);
        const unit = units.get(part) ?? (parts.length > 1 ? `css-string:${baseOffset + start}` : undefined);
        for (const piece of parts) {
          spans.push({ kind: "label", text: piece.text, line: piece.line, decoded: true, offset: piece.offset,
            ...(unit === undefined ? {} : { unit }) });
        }
        return undefined;
      });
    }
    if (property !== "text-transform") return;
    if (this.rule === null ? context !== "declarationList" : firstLetterOnly(this.rule)) return;
    let forcedAt: number | undefined;
    cssTree.walk(value, function (part) {
      if (forcedAt === undefined && part.type === "Identifier" && WRITING_CASE_TRANSFORMS.has(cssName(part.name ?? ""))) {
        forcedAt = location(part).start.offset;
      }
    });
    if (forcedAt !== undefined) {
      const at = location(node);
      const propertyLine = physicalLine(at.start.offset);
      const valueLine = physicalLine(forcedAt);
      if (propertyLine === valueLine) {
        spans.push({ kind: "case-style", text: source.slice(at.start.offset, at.end.offset), line: valueLine, offset: at.start.offset });
      } else {
        const unit = `css-case:${baseOffset + at.start.offset}`;
        spans.push({ kind: "case-style", text: source.slice(at.start.offset, forcedAt), line: propertyLine, offset: at.start.offset, unit });
        spans.push({ kind: "case-style", text: source.slice(forcedAt, at.end.offset), line: valueLine, offset: forcedAt, unit });
      }
    }
  });
  return spans.sort((left, right) => left.offset - right.offset || left.line - right.line).map(({ offset: _offset, ...span }) => span);
}
