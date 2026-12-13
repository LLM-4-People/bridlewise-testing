import { parse as parseSvelte } from "svelte/compiler";

import type { WritingSpan } from "../../../shared/writing/policy.ts";
import { sourceViewOf } from "./source-view.ts";
import { codeWritingSpans } from "./writing-code.ts";
import { cssWritingSpans } from "./writing-css.ts";
import { htmlWritingSpans } from "./writing-html.ts";
import { markdownWritingSpans } from "./writing-markdown.ts";
import { svelteWritingSpans } from "./writing-svelte.ts";

/** One component parse supplies markup/CSS and source ranges for each JavaScript script region. */
function componentWritingSpans(path: string, source: string): readonly WritingSpan[] {
  const parsed = parseSvelte(source, { modern: true, filename: path });
  const spans = [...svelteWritingSpans(path, source, parsed)];
  const view = sourceViewOf(source, path);
  for (const script of [parsed.module, parsed.instance]) {
    if (script == null) continue;
    const range = script.content as unknown as { start?: unknown; end?: unknown };
    const start = range.start;
    const end = range.end;
    if (typeof start !== "number" || typeof end !== "number" || !Number.isInteger(start) || !Number.isInteger(end)
      || start < 0 || end < start || end > source.length) {
      throw new SyntaxError(path + ": Svelte script writing has no physical source range");
    }
    const lineOffset = view.lineAt(start) - 1;
    // The script is actual JavaScript/TypeScript, not Svelte markup. Babel's
    // existing source owner traverses it once and keeps its own exclusions.
    spans.push(...codeWritingSpans(path + ".ts", source.slice(start, end)).map((span) => ({ ...span,
      line: span.line + lineOffset,
      ...(span.unit === undefined ? {} : { unit: "script:" + start + ":" + span.unit }),
    })));
  }
  return spans;
}

/** Format adapters extract source-owned text; only the shared policy judges it. */
export function markupWritingSpans(path: string, source: string): readonly WritingSpan[] {
  const normalized = path.toLowerCase().replace(/\.tmpl$/u, "");
  if (/\.(?:md|markdown)$/u.test(normalized) || /(?:^|\/)(?:humans|llms)\.txt$/u.test(normalized)) {
    return markdownWritingSpans(path, source);
  }
  if (/\.svg$/iu.test(path) || /\.(?:html|htm)$/u.test(normalized)) return htmlWritingSpans(path, source);
  if (normalized.endsWith(".svelte")) return componentWritingSpans(path, source);
  if (normalized.endsWith(".css")) return cssWritingSpans(path, source);
  throw new SyntaxError("Unsupported writing markup format: " + path);
}
