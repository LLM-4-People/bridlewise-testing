import { parseFragment, type DefaultTreeAdapterTypes } from "parse5";

import { extractMarkdownWriting, markdownHtmlDiscoverySource } from "../../../shared/markdown.ts";
import { WRITING_MARKUP, writingMarkupFlow, type WritingSpan } from "../../../shared/writing/policy.ts";
import { markdownFrontMatterRange } from "../../src/workflow/failure-owners.ts";
import { blankSourceText, sourceViewOf } from "./source-view.ts";
import { yamlWritingSpans } from "./writing-data.ts";
import { htmlWritingSpans, isWritingTemplateSource, maskWritingTemplates } from "./writing-html.ts";

type Edit = Readonly<{ start: number; end: number; replacement: string }>;

/** Reader-facing Markdown and embedded HTML keep the line numbers of the committed file. */
export function markdownWritingSpans(path: string, source: string): readonly WritingSpan[] {
  // Both parsers use physical lines. Normalize CRLF once so their source indices agree.
  const normalized = source.replaceAll("\r\n", "\n");
  const front = normalized.startsWith("---\n") ? markdownFrontMatterRange(normalized + "\n") : null;
  const spans: WritingSpan[] = [];
  let body = normalized;
  if (front) {
    spans.push(...yamlWritingSpans(normalized.slice(front.start, front.end), 1, path));
    body = blankSourceText(normalized.slice(0, front.body)) + normalized.slice(front.body);
  }
  const usesLiquid = isWritingTemplateSource(path, normalized);
  const hasTemplate = usesLiquid && (body.includes("{{") || body.includes("{%"));
  if (!body.includes("<") && !hasTemplate) return [...spans, ...extractMarkdownWriting(body)];

  const discovery = markdownHtmlDiscoverySource(body);
  const masked = hasTemplate ? maskWritingTemplates(discovery) : discovery;
  // Transfer only Liquid's changes. Markdown still needs its original literal code.
  if (discovery !== masked) {
    const chars = body.split("");
    for (let i = 0; i < masked.length; i += 1) if (masked[i] !== discovery[i]) chars[i] = masked[i]!;
    body = chars.join("");
  }
  if (!masked.includes("<")) return [...spans, ...extractMarkdownWriting(body)];

  const edits: Edit[] = [];
  const view = sourceViewOf(body, path);
  const edit = (start: number, end: number, placeholder = ""): void => {
    const breaks = body.slice(start, end).match(/\n/gu)?.length ?? 0;
    edits.push({ start, end, replacement: placeholder + "\n".repeat(breaks) });
  };
  const html = (start: number, end: number): void => {
    const line = view.lineAt(start);
    const original = discovery.slice(start, end);
    const templates = hasTemplate && original !== masked.slice(start, end);
    for (const span of htmlWritingSpans(path, original, { templates })) {
      spans.push({ ...span, line: line + span.line - 1, unit: `embedded:${start}:${span.unit ?? span.line}` });
    }
  };
  let lineEdges: { starts: Set<number>; ends: Set<number> } | undefined;
  const fillsLine = (from: number, end: number): boolean => {
    if (!lineEdges) {
      lineEdges = { starts: new Set(), ends: new Set() };
      let start = 0;
      for (const line of body.split("\n")) {
        const first = line.search(/\S/u);
        if (first >= 0) {
          lineEdges.starts.add(start + first);
          lineEdges.ends.add(start + line.trimEnd().length);
        }
        start += line.length + 1;
      }
    }
    return lineEdges.starts.has(from) && lineEdges.ends.has(end);
  };
  const walk = (node: DefaultTreeAdapterTypes.Node): void => {
    const loc = node.sourceCodeLocation;
    if (loc && node.nodeName === "#comment") {
      html(loc.startOffset, loc.endOffset);
      edit(loc.startOffset, loc.endOffset);
      return;
    }
    if ("tagName" in node && node.sourceCodeLocation?.startTag) {
      const loc = node.sourceCodeLocation;
      const from = node.sourceCodeLocation.startTag.startOffset;
      const openEnd = node.sourceCodeLocation.startTag.endOffset;
      const tag = node.tagName.toLowerCase();
      const end = loc.endOffset;
      if (end < openEnd) throw new SyntaxError(`Unclosed HTML element in Markdown at line ${view.lineAt(from)}`);
      const literal = WRITING_MARKUP.literalElements.has(tag);
      const roles = (node.attrs.find(attr => attr.name === "role")?.value ?? "").trim().toLowerCase().split(/\s+/u);
      const context = writingMarkupFlow(tag, roles, {kind: "prose", inline: true});
      const interactive = WRITING_MARKUP.labelElements.has(tag) && tag !== "a";
      // A leading anchor can be a whole control. In a sentence, its words inherit the prose.
      if (literal || tag === "template" || context.boundary || interactive || tag === "a" && fillsLine(from, end)) {
        html(from, end);
        edit(from, end, WRITING_MARKUP.inlineLiteralElements.has(tag) || interactive || tag === "a" ? "`0`" : " ");
        return;
      }
      // Bare placeholders in prose can look like custom elements. An authored closing tag
      // or explicit attributes distinguish inline markup from a command argument.
      if (loc.endTag || node.attrs.length || tag === "br" || tag === "hr" || tag === "img" || tag === "input") {
        if (node.attrs.length) html(from, openEnd);
        edit(from, openEnd, tag === "br" || tag === "hr" ? " " : "");
        if (loc.endTag) edit(loc.endTag.startOffset, loc.endTag.endOffset);
      }
    }
    if ("childNodes" in node) for (const child of node.childNodes) walk(child);
  };
  walk(parseFragment(masked, { sourceCodeLocationInfo: true, scriptingEnabled: false }));
  let previous = 0;
  const prose: string[] = [];
  for (const entry of edits.sort((a, b) => a.start - b.start)) {
    if (entry.start < previous) continue;
    prose.push(body.slice(previous, entry.start), entry.replacement);
    previous = entry.end;
  }
  prose.push(body.slice(previous));
  return [...spans, ...extractMarkdownWriting(prose.join(""))];
}
