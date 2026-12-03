import { extractMarkdownWriting } from "../markdown.ts";
import repositoryPolicy from "./style.json" with { type: "json" };

/** Authored reader-facing text, located in its original source by the format's parser. */
export type WritingSpan = Readonly<{
  line: number;
  text: string;
  kind: "prose" | "label" | "case-style" | "file-description";
  /** Original filename for an inventory description. */
  subject?: string;
  /** Identifies parts of one visible phrase. Concatenate their text verbatim, including soft breaks. */
  unit?: string;
  /** A code or data fragment occupies this position. Its literal contents stay outside the verifier. */
  opaque?: true;
  /** The source parser identified the start of a paragraph, comment or sentence. */
  sentenceStart?: true;
  /** The parser already interpreted the format's escapes. */
  decoded?: true;
}>;

export type WritingPolicy = Readonly<{
  /** Exact spellings, including multiword names and deliberately lowercase tools. */
  names: readonly string[];
  /** Specific interchangeable introductions that can be removed without losing the claim. */
  filler: readonly string[];
}>;

export const WRITING_CASE_TRANSFORMS: ReadonlySet<string> = new Set(["uppercase", "capitalize", "lowercase"]);

const inlineLiteralElements = new Set(["code", "kbd", "samp", "q", "cite"]);

/** Native elements, accessibility roles and attributes that supply visible or spoken copy. */
export const WRITING_MARKUP = {
  labelElements: new Set(["a", "button", "caption", "h1", "h2", "h3", "h4", "h5", "h6", "heading", "label", "legend", "option", "summary", "title"]),
  textAttributes: new Set(["alt", "aria-label", "aria-description", "aria-roledescription", "title", "placeholder", "label", "helpertext", "caption", "defaultmessage"]),
  inlineLiteralElements,
  literalElements: new Set([...inlineLiteralElements, "pre", "script", "style", "codeblock", "syntaxhighlighter", "blockquote", "textarea"]),
  inputLabelTypes: new Set(["button", "submit", "reset"]),
  labelRoles: new Set(["button", "heading", "link", "tab", "menuitem", "menuitemcheckbox", "menuitemradio", "checkbox", "radio", "option", "switch"]),
} as const;

// Block elements give their contents a separate paragraph.
const FLOW_BOUNDARIES = new Set([
  "address", "article", "aside", "body", "dd", "div", "dl", "dt", "fieldset", "figcaption", "figure",
  "footer", "form", "header", "hgroup", "li", "main", "nav", "ol", "p", "section", "table", "td", "th", "ul",
]);

export type MarkupWritingFlow = Readonly<{ kind: "prose" | "label"; inline: boolean }>;

/** Select the visible phrase a markup element contributes to, across source formats. */
export function writingMarkupFlow(tag: string, roles: readonly string[], current: MarkupWritingFlow): MarkupWritingFlow & Readonly<{ boundary: boolean; excluded?: true; opaque?: true }> {
  if (WRITING_MARKUP.literalElements.has(tag)) return { ...current, excluded: true,
    ...(WRITING_MARKUP.inlineLiteralElements.has(tag) ? { boundary: false, opaque: true as const } : { boundary: true }) };
  const label = WRITING_MARKUP.labelElements.has(tag) || roles.some((role) => WRITING_MARKUP.labelRoles.has(role));
  if (tag === "a" && current.inline || !label && !FLOW_BOUNDARIES.has(tag)) return { ...current, boundary: false };
  return { kind: label ? "label" : "prose", boundary: true,
    inline: label || ["p", "li", "td", "th", "dt", "dd", "figcaption"].includes(tag) };
}

/** Explicit external attribution or a marked copied example, not quotation marks alone. */
export function isExternalWritingQuote(prefix: string): boolean {
  return /\b(?:provider|server|client|user|tool|upstream(?:\s+(?:source|documentation|docs))?|external\s+(?:source|documentation|response))\s+(?:replied|responded|said|says|reported|returned|wrote|stated|printed|emitted)\s*:?\s*$/iu.test(prefix)
    || /\b(?:quoted|copied|verbatim)\s+(?:example|text|output|response|excerpt)\s*:\s*$/iu.test(prefix);
}

export const DEFAULT_WRITING_POLICY: WritingPolicy = repositoryPolicy;

export type WritingRule = "writing_em_dash" | "writing_formulaic_phrase" | "writing_sentence_case" | "writing_forced_case" | "writing_file_description";

export const WRITING_GUIDANCE: Readonly<Record<WritingRule, string>> = {
  writing_em_dash: "Replace the em dash with a comma, parentheses or a new sentence.",
  writing_formulaic_phrase: "Remove the stock introduction and state the specific fact.",
  writing_sentence_case: "Use sentence case. Keep proper names and abbreviations in their established form.",
  writing_forced_case: "Preserve the authored capitalization when displaying this label.",
  writing_file_description: "Describe this file's responsibility or behavior.",
};

type Match = Readonly<{rule: WritingRule; start: number; end: number; anchor?: number}>;
const WORD = /[\p{L}\p{N}][\p{L}\p{M}\p{N}_]*(?:[.’'][\p{L}\p{M}\p{N}_]+)*/gu;
const IDENTIFIER = /_|[a-z][A-Z]|\p{N}|\.[a-z]/u;

function escapePattern(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

export function writingMatcher(policy: WritingPolicy = DEFAULT_WRITING_POLICY) {
  const alternatives = [...policy.names].filter(Boolean).sort((a, b) => b.length - a.length).map(escapePattern);
  const names = new RegExp("(?<![\\p{L}\\p{N}_])(?:" + alternatives.join("|") + ")(?![\\p{L}\\p{N}_])", "gu");
  const templates = policy.filler.filter(Boolean).map(text => text.trim().split(/\s+/u)
    .map(word => escapePattern(word).replace(/['’‘]/gu, "['’‘]")).join("\\s+"));
  const phrases = new RegExp("\\b(?:" + templates.join("|") + ")\\b", "giu");

  return (span: WritingSpan): readonly Match[] => {
    const source = span.text;
    if (span.kind === "case-style") return [{rule: "writing_forced_case", start: 0, end: source.length}];
    const hits: Match[] = [];
    function matches(rule: WritingRule, pattern: RegExp, text = source): void {
      for (const match of text.matchAll(pattern)) hits.push({rule, start: match.index, end: match.index + match[0].length});
    }
    // Inventory metadata includes code literals. The parser supplies visible prose separately.
    if (span.kind === "file-description") {
      const stem = span.subject?.replace(/^.*[\\/]/u, "").replace(/\.[^.]+$/u, "");
      const description = source.trim().replace(/^[\s:,.\-–—]+/u, "").replaceAll("`", "").toLowerCase();
      if (stem && description === "the " + stem.toLowerCase() + " module.") {
        hits.push({rule: "writing_file_description", start: 0, end: source.length});
      }
      return hits;
    }

    matches("writing_em_dash", span.decoded ? /\u2014/gu : /\u2014|&(?:mdash|#0*8212|#x0*2014);/giu);
    if (templates.length) matches("writing_formulaic_phrase", phrases);

    // An admitted name occupies its original place in the sentence. Keep the
    // buffer length unchanged so a diagnostic points to the actual source part.
    const marker = (word: string) => "0".padEnd(word.length);
    const masked = (alternatives.length ? source.replace(names, marker) : source)
      .replace(/\b[A-Z][A-Z0-9]*(?:-[A-Z0-9]+)*-[0-9]+[A-Z]?\b/gu, marker)
      .replace(/\b(?:e\.g|i\.e|etc|vs|Mr|Mrs|Dr|Prof)\./gu, marker);
    const rule = "writing_sentence_case";
    let first = true;
    let end = 0;
    for (const word of masked.matchAll(WORD)) {
      const separator = masked.slice(end, word.index);
      const boundary = /[.!?][”’"')]?\s+["'“‘(]*$/u.exec(separator);
      const atStart = first ? span.kind === "label" || span.sentenceStart === true : boundary !== null;
      end = word.index + word[0].length;
      first = false;
      if (!/[A-Za-z]/u.test(word[0]) || IDENTIFIER.test(word[0])) continue;
      if (atStart && /^[a-z]/u.test(word[0])) {
        hits.push({rule, start: boundary ? word.index - boundary[0].length : word.index, end, anchor: word.index});
      } else if (span.kind === "label" && ((!atStart && /^[A-Z]/u.test(word[0])) || /^[A-Z]{2,}$/u.test(word[0]))) {
        hits.push({rule, start: word.index, end});
      }
    }
    if (span.kind === "prose") matches(rule, /\b[A-Z]{2,}(?:\s+[A-Z]{2,}){2,}\b/gu, masked);
    return hits;
  };
}

export function writingJudge(policy?: WritingPolicy) {
  const match = writingMatcher(policy);
  return (span: WritingSpan): readonly WritingRule[] => [...new Set(match(span).map(hit => hit.rule))];
}

export function findingsForSpans(
  spans: readonly WritingSpan[], match: ReturnType<typeof writingMatcher>, lines?: ReadonlySet<number>,
): readonly {line: number; rule: WritingRule}[] {
  const units = new Map<string | WritingSpan, WritingSpan[]>();
  for (const span of spans) {
    const key = span.unit === undefined ? span : JSON.stringify([span.kind, span.decoded, span.unit]);
    const parts = units.get(key);
    if (parts) parts.push(span);
    else units.set(key, [span]);
  }
  const byLine = new Map<number, Set<WritingRule>>();
  for (const parts of units.values()) {
    if (lines && !parts.some(part => lines.has(part.line))) continue;
    const first = parts[0]!;
    let text = "";
    const locations = parts.map(part => {
      const start = text.length;
      text += part.opaque ? "0" : part.text;
      return {line: part.line, start, end: text.length};
    });
    // Source parts are ordered by their end offset, including empty fragments.
    function firstPartAfter(offset: number): number {
      let lower = 0;
      let upper = locations.length;
      while (lower < upper) {
        const middle = lower + Math.floor((upper - lower) / 2);
        if (locations[middle]!.end <= offset) lower = middle + 1;
        else upper = middle;
      }
      return lower;
    }
    for (const hit of match({...first, text})) {
      const anchor = hit.anchor ?? hit.start;
      let overlap = locations[firstPartAfter(anchor)];
      if (!overlap || (lines && !lines.has(overlap.line))) {
        overlap = undefined;
        for (let index = firstPartAfter(hit.start); index < locations.length; index += 1) {
          const part = locations[index]!;
          if (part.start >= hit.end) break;
          if (part.start < part.end && (!lines || lines.has(part.line))) {
            overlap = part;
            break;
          }
        }
      }
      if (!overlap) continue;
      const rules = byLine.get(overlap.line) ?? new Set<WritingRule>();
      byLine.set(overlap.line, rules.add(hit.rule));
    }
  }
  return [...byLine.keys()].sort((a, b) => a - b).flatMap(line =>
    [...byLine.get(line)!].sort().map(rule => ({line, rule})));
}

/** Judge the publisher's own title or Markdown fragment before adding external records. */
export function lintAuthoredText(text: string, format: "label" | "markdown", policy?: WritingPolicy) {
  const spans: readonly WritingSpan[] = format === "label"
    ? [{line: 1, text, kind: "label", decoded: true}]
    : extractMarkdownWriting(text);
  return findingsForSpans(spans, writingMatcher(policy));
}
