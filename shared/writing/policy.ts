/** Public writing adapter: runtime policy comes from the engine's pure shared owner; Markdown keeps its existing grammar. */
import { extractMarkdownWriting } from "../markdown.ts";
import { findingsForSpans, lintAuthoredLabel, writingMatcher, type WritingPolicy } from "../../engine/src/shared/writing-policy.ts";

export {
  DEFAULT_WRITING_POLICY, WRITING_GUIDANCE,
  findingsForSpans, writingJudge, writingMatcher,
} from "../../engine/src/shared/writing-policy.ts";
export type {
  WritingPolicy, WritingRule, WritingSpan,
} from "../../engine/src/shared/writing-policy.ts";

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


/** Judge the publisher's own title or Markdown fragment before adding external records. */
export function lintAuthoredText(text: string, format: "label" | "markdown", policy?: WritingPolicy) {
  return format === "label"
    ? lintAuthoredLabel(text, policy)
    : findingsForSpans(extractMarkdownWriting(text), writingMatcher(policy));
}
