/**
 * THE ONE MARKDOWN PARSER — markdown → a tree of PLAIN NODES (no HTML, ever),
 * shared by the cockpit's renderer (`src/cockpit/render/Prose.svelte`) and the
 * repository's link and code-span checks (`extractMarkdown`: the dead-link
 * ratchet, `engine/src/workflow/record-links.ts`, and the briefing check).
 * One grammar for both, so what a reader sees as a link is what the checks
 * judge as one (UR-16: a second, regex parser once judged code spans as
 * links and missed titled, angle-bracket and reference links).
 *
 * PROVENANCE: the safe-subset parser the old tree used for chat markdown
 * (`src/lib/shared/markdown-parser.ts`) was the right shape — pure TS, no
 * DOM, no HTML strings, rendered by a Svelte component that escapes every
 * node. The cockpit's import law (§13, tests/cockpit/cockpit-no-legacy-
 * imports.test.ts) forbade importing the old tree (now deleted), so this
 * is a PORT, not an import: the same node model and the same
 * security posture, extended here with the pieces model output actually uses
 * and the old parser dropped on the floor (tables, bare-URL autolinks,
 * strikethrough, backslash escapes).
 *
 * NO npm markdown dependency was added: the tree has none (package.json
 * carries only nanostores + zod), no CDN is permitted (§12.4), and the safe
 * subset is ~450 lines that we can audit line by line. A general-purpose
 * parser (marked/markdown-it) emits an HTML STRING, which would force
 * `{@html}` on untrusted model output — precisely the thing the renderer
 * guard (tests/cockpit/render-sanitization-owner.test.ts) forbids.
 *
 * SECURITY MODEL — the whole reason this file returns nodes, not markup:
 *   - every leaf is a `text`/`code` node carrying a plain string; the Svelte
 *     renderer interpolates it with `{value}`, so the DOM never parses it as
 *     markup. There is no code path from model output to innerHTML.
 *   - link hrefs are allowlisted to http/https/mailto. Anything else
 *     (javascript:, data:, vbscript:, a protocol-relative //host, a
 *     tab/newline-obfuscated "java\tscript:") DEMOTES the link to its plain
 *     text — the text still renders, the href is dropped.
 *   - raw HTML in the source is NOT parsed. `<script>alert(1)</script>` is
 *     text, and renders as the literal characters.
 *
 * STREAMING: lenient by construction. An unmatched `**`, `*`, `~~`, `` ` ``
 * or an unclosed fence renders as literal text / a code block to the end, so
 * a half-arrived token never produces broken structure.
 *
 * HONESTY: the parser only ever reports structure the source actually has.
 * It never invents a heading, never promotes a line to a list, and when a
 * document is past the caller's budget it is told so explicitly
 * (`parseProseBounded`) rather than being handed a silently truncated
 * tree.
 *
 * NAMING. The exported and internal symbols here deliberately do NOT share
 * names with the old tree's `markdown-parser.ts`. They are not the same
 * functions: this fork adds tables, bare-URL autolinks, strikethrough,
 * backslash escapes, tilde fences, a bounded entry point, and a hardened
 * link allowlist, and the import law (§13) means the two can never be
 * deduplicated into one owner while the old tree lives. Distinct names say
 * that plainly, and keep the scattered-helper guard meaningful instead of
 * teaching it to ignore a real collision.
 */

/**
 * What the extraction collects while the one grammar scans: every link
 * destination (inline, reference definition, image, autolink) and every code
 * span, with the 1-based line it starts on. The renderer passes none.
 */
type Collector = Readonly<{
  links: { target: string; line: number }[];
  codeSpans: { text: string; line: number }[];
  writing?: MarkdownWritingSpan[];
  writingState?: { nextUnit: number; ignoredLines: Set<number> };
  htmlDiscovery?: Readonly<{
    originalSource: string;
    restore(value: string): string;
    markerAt(value: string, at: number): string | undefined;
    escaped: Set<string>;
  }>;
}>;

/** The scan's context: the reference definitions in force, and the collector (absent when rendering). */
type InlineContext = Readonly<{
  definitions: ReadonlyMap<string, string>;
  collector?: Collector;
  writingKind?: "prose" | "label";
  /** A data cell may begin with a status or another literal value. */
  tableValue?: true;
  writingCursor?: { atStart: boolean; unit: string; lastLine?: number };
  quoted?: boolean;
  fileDescription?: boolean;
}>;

const NO_DEFINITIONS: ReadonlyMap<string, string> = new Map();

export type InlineNode =
  | { readonly type: "text"; readonly text: string }
  | { readonly type: "code"; readonly code: string }
  | { readonly type: "bold"; readonly children: readonly InlineNode[] }
  | { readonly type: "italic"; readonly children: readonly InlineNode[] }
  | { readonly type: "strike"; readonly children: readonly InlineNode[] }
  | { readonly type: "link"; readonly href: string; readonly children: readonly InlineNode[] };

export type MdListItem = Readonly<{
  readonly children: readonly InlineNode[];
  readonly subBlocks: readonly MdBlock[];
}>;

export type CellAlign = "left" | "center" | "right" | "none";

export type MdBlock =
  | { readonly type: "code"; readonly lang: string; readonly code: string }
  | { readonly type: "paragraph"; readonly children: readonly InlineNode[] }
  | {
      readonly type: "heading";
      readonly level: 1 | 2 | 3 | 4 | 5 | 6;
      readonly children: readonly InlineNode[];
    }
  | { readonly type: "hr" }
  | { readonly type: "blockquote"; readonly children: readonly MdBlock[] }
  | { readonly type: "list"; readonly ordered: boolean; readonly items: readonly MdListItem[] }
  | {
      readonly type: "table";
      readonly align: readonly CellAlign[];
      readonly header: readonly (readonly InlineNode[])[];
      readonly rows: readonly (readonly (readonly InlineNode[])[])[];
    };

/**
 * Safe link schemes. Deliberately an ALLOWLIST: a denylist of "javascript:"
 * loses to `java\0script:`, `JaVaScRiPt:`, and `&#106;avascript:`.
 */
const SAFE_URL = /^(?:https?:\/\/|mailto:)/i;

/**
 * Characters stripped before the scheme test. Browsers ignore control
 * characters, tabs and newlines INSIDE a scheme, so a `java&#9;script:`
 * href navigates as javascript: while sailing past a naive regex. Removing
 * them first means the allowlist sees the scheme the BROWSER will see.
 * Written as explicit \uXXXX escapes: a literal control character in regex
 * source is unreadable, and a literal U+000A is a syntax error.
 */
const URL_NOISE =
  /[\u0000-\u0020\u007F-\u00A0\u1680\u2000-\u200F\u2028-\u202F\u205F\u3000\uFEFF]/g;

export function isSafeLinkTarget(href: string): boolean {
  const cleaned = href.replace(URL_NOISE, "");
  // A protocol-relative URL ("//evil.example") inherits the page scheme and
  // is not in the allowlist.
  if (cleaned.startsWith("//")) return false;
  return SAFE_URL.test(cleaned);
}

/** Normalize a link target for rendering. Only called after isSafeLinkTarget. */
export function safeHref(href: string): string {
  return href.replace(URL_NOISE, "").trim();
}

// ── Stream linkify ──────────────────────────────────────────────────────────

export type StreamSegment =
  | Readonly<{ kind: "text"; text: string }>
  | Readonly<{ kind: "link"; href: string; text: string }>;

/**
 * Bare URLs in PLAIN STREAM TEXT (a command's output, leftover text) become
 * link segments — the same word-boundary scan, the same trailing-punctuation
 * trim and the SAME allowlist as markdown's autolink, so there is one place
 * a URL is judged safe to become an anchor.
 *
 * Deliberately NARROWER than the autolink on top of that: http(s) only. A
 * stream is not prose — `mailto:` in a build log is far likelier quoted
 * data than a door, and being wrong in that direction costs a link, never
 * an unwanted one.
 *
 * THE RAW TEXT IS THE INVARIANT: the segments' words concatenate back to
 * the input byte-for-byte (the link's words ARE the raw characters; only
 * the href is minted). That is what keeps a stream's selection-copy and its
 * copy button verbatim — mutation-tested against this exact property.
 */
export function linkifyStreamText(text: string): readonly StreamSegment[] {
  const out: StreamSegment[] = [];
  let plain = "";
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if ((ch === "h" || ch === "H") && (i === 0 || /[\s(<]/.test(text[i - 1]!))) {
      AUTOLINK_RE.lastIndex = i;
      const m = AUTOLINK_RE.exec(text);
      if (m !== null) {
        const raw = m[0].replace(AUTOLINK_TRAIL, "");
        if (raw.length > 0 && /^https?:\/\//i.test(raw) && isSafeLinkTarget(raw)) {
          if (plain.length > 0) {
            out.push({ kind: "text", text: plain });
            plain = "";
          }
          out.push({ kind: "link", href: safeHref(raw), text: raw });
          i += raw.length;
          continue;
        }
      }
    }
    plain += ch;
    i += 1;
  }
  if (plain.length > 0) out.push({ kind: "text", text: plain });
  return out;
}

// ── Inline parser ───────────────────────────────────────────────────────────

/** Bare URLs the model wrote without markdown link syntax. */
const AUTOLINK_RE = /(?:https?:\/\/|mailto:)[^\s<>"'`\\]+/y;
/** Trailing characters that are almost always sentence punctuation, not URL. */
const AUTOLINK_TRAIL = /[.,;:!?)\]}'"]+$/;
/** Punctuation a backslash may escape (CommonMark's set). */
const ESCAPABLE = /[\\`*_{}[\]()#+\-.!>~|]/;

/** How many line breaks `input` holds before `index` (the line an offset is on, relative to the input's first line). */
function linesBefore(input: string, index: number): number {
  let count = 0;
  for (let at = input.indexOf("\n"); at !== -1 && at < index; at = input.indexOf("\n", at + 1)) count += 1;
  return count;
}

/** A reference label as CommonMark matches it: case-folded, inner whitespace collapsed. */
function normalizeLabel(label: string): string {
  return label.trim().replace(/\s+/gu, " ").toLowerCase();
}

/** `text` with its backslash escapes resolved (a destination's `\_` is `_`). */
function unescapeText(text: string): string {
  return text.replace(/\\([\\`*_{}[\]()#+\-.!>~|<"'])/gu, "$1");
}

/** The index of the `]` that closes the `[` at `open` (nested brackets balanced, escapes skipped), or -1. */
function closingBracket(input: string, open: number): number {
  let depth = 0;
  for (let j = open; j < input.length; j += 1) {
    const ch = input[j];
    if (ch === "\\") { j += 1; continue; }
    if (ch === "[") depth += 1;
    else if (ch === "]") { depth -= 1; if (depth === 0) return j; }
  }
  return -1;
}

/**
 * An inline link's `(destination "title")` starting at `open` (the `(`): the
 * destination (`<…>` or a run without spaces whose parentheses balance), an
 * optional title in `"…"`, `'…'` or `(…)`, then `)`. `undefined` when the
 * text after `]` is not one (the `[` is then literal text).
 */
function inlineDestination(input: string, open: number): Readonly<{ destination: string; end: number }> | undefined {
  let j = open + 1;
  const skipSpace = (): void => { while (j < input.length && (input[j] === " " || input[j] === "\t" || input[j] === "\n")) j += 1; };
  skipSpace();
  let destination: string;
  if (input[j] === "<") {
    const close = input.indexOf(">", j + 1);
    if (close === -1) return undefined;
    destination = input.slice(j + 1, close);
    if (/[<\n]/u.test(destination)) return undefined;
    j = close + 1;
  } else {
    const start = j;
    let depth = 0;
    while (j < input.length) {
      const ch = input[j]!;
      if (ch === "\\" && j + 1 < input.length) { j += 2; continue; }
      if (ch === " " || ch === "\t" || ch === "\n") break;
      if (ch === "(") depth += 1;
      else if (ch === ")") { if (depth === 0) break; depth -= 1; }
      j += 1;
    }
    if (depth !== 0) return undefined;
    destination = input.slice(start, j);
  }
  skipSpace();
  const quote = input[j];
  if (quote === "\"" || quote === "'" || quote === "(") {
    const closer = quote === "(" ? ")" : quote;
    let k = j + 1;
    while (k < input.length && input[k] !== closer) k += input[k] === "\\" ? 2 : 1;
    if (k >= input.length) return undefined;
    j = k + 1;
    skipSpace();
  }
  if (input[j] !== ")") return undefined;
  return { destination: unescapeText(destination), end: j + 1 };
}

/** The length of the run of backticks starting at `index`. */
function backtickRun(input: string, index: number): number {
  let n = 0;
  while (input[index + n] === "`") n += 1;
  return n;
}

/** The next closing backtick run of exactly the opener's length. */
function closingBacktickRun(input: string, at: number, run: number): number {
  for (let next = input.indexOf("`", at + run); next !== -1; next = input.indexOf("`", next + backtickRun(input, next))) {
    if (backtickRun(input, next) === run) return next;
  }
  return -1;
}

function scanInline(input: string, context: InlineContext = { definitions: NO_DEFINITIONS }, line = 1): readonly InlineNode[] {
  const nodes: InlineNode[] = [];
  let i = 0;
  let text = "";
  let textAt = 0;
  const lineAt = (index: number): number => line + linesBefore(input, index);
  const writingCursor: { atStart: boolean; unit: string; lastLine?: number } = context.writingCursor ?? { atStart: !context.tableValue, unit: `markdown:${context.collector?.writingState?.nextUnit ?? 0}` };
  if (context.writingCursor === undefined && context.collector?.writingState !== undefined) context.collector.writingState.nextUnit += 1;
  const inlineContext = { ...context, writingCursor };
  const collect = (target: string, index: number): void => {
    context.collector?.links.push({ target, line: lineAt(index) });
  };
  /**
   * A link to `destination` worded `linkText` (at `index` of the input, its
   * words at `wordsAt`): an anchor when the scheme is safe, else its words.
   * An inline link is collected here; a reference link's destination is its
   * definition's, collected once where it is defined.
   */
  const pushLink = (destination: string, linkText: string, index: number, wordsAt: number, inline: boolean): void => {
    if (inline) collect(destination, index);
    const children = scanInline(linkText, inlineContext, lineAt(wordsAt));
    if (isSafeLinkTarget(destination)) {
      nodes.push({ type: "link", href: safeHref(destination), children });
    } else {
      // Unsafe or local: keep the words, drop the target. Nothing is
      // hidden from the reader; the link simply cannot navigate.
      nodes.push(...children);
    }
  };

  function flushText(): void {
    if (text.length > 0) {
      nodes.push({ type: "text", text });
      if (context.collector?.writing !== undefined && context.quoted !== true) {
        for (const [offset, part] of text.split("\n").entries()) {
          if (part.trim().length === 0 && writingCursor.lastLine === undefined) continue;
          const physicalLine = lineAt(textAt) + offset;
          if (context.collector.writingState?.ignoredLines.has(physicalLine)) continue;
          const hasWord = /[\p{L}\p{N}]/u.test(part);
          const separator = writingCursor.lastLine !== undefined && physicalLine > writingCursor.lastLine
            ? "\n".repeat(physicalLine - writingCursor.lastLine) : "";
          context.collector.writing.push({
            text: separator + part,
            line: physicalLine,
            kind: context.writingKind ?? "prose",
            unit: writingCursor.unit,
            ...(writingCursor.atStart && hasWord ? { sentenceStart: true as const } : {}),
          });
          writingCursor.lastLine = physicalLine;
          if (hasWord) writingCursor.atStart = false;
        }
      }
      text = "";
    }
  }
  function emitOpaque(at: number): void {
    const writing = context.collector?.writing;
    const physicalLine = lineAt(at);
    if (writing === undefined || context.quoted === true || context.collector?.writingState?.ignoredLines.has(physicalLine)) return;
    if (writingCursor.lastLine !== undefined && physicalLine > writingCursor.lastLine) {
      writing.push({ text: "\n".repeat(physicalLine - writingCursor.lastLine), line: physicalLine,
        kind: context.writingKind ?? "prose", unit: writingCursor.unit });
    }
    writing.push({ text: "", line: physicalLine, kind: context.writingKind ?? "prose", unit: writingCursor.unit, opaque: true });
    writingCursor.atStart = false;
    writingCursor.lastLine = physicalLine;
  }
  function appendText(value: string, at: number): void {
    if (text.length === 0) textAt = at;
    text += value;
  }

  while (i < input.length) {
    const ch = input[i]!;

    // Backslash escape: `\*` is a literal asterisk, not an emphasis marker.
    if (ch === "\\") {
      const next = input[i + 1];
      if (next === "<" || next === "{") {
        const discovery = context.collector?.htmlDiscovery;
        const marker = discovery?.markerAt(input, i + 2);
        if (marker !== undefined) discovery!.escaped.add(marker);
      }
      if (next !== undefined && ESCAPABLE.test(next)) {
        appendText(next, i);
        i += 2;
        continue;
      }
    }

    // Inline code: a run of N backticks closes at the next run of exactly
    // N (CommonMark), so ``a ` b`` is one span. Highest precedence —
    // markers (and link syntax) inside a code span are literal.
    if (ch === "`") {
      const run = backtickRun(input, i);
      const close = closingBacktickRun(input, i, run);
      if (close === -1) {
        appendText(input.slice(i, i + run), i);
        i += run;
        continue;
      }
      flushText();
      const raw = input.slice(i + run, close).replace(/\n/gu, " ");
      const code = raw.length > 1 && raw.startsWith(" ") && raw.endsWith(" ") && raw.trim().length > 0 ? raw.slice(1, -1) : raw;
      context.collector?.codeSpans.push({ text: code, line: lineAt(i) });
      if (code.trim().length > 0) emitOpaque(i);
      if (i === 0 && context.fileDescription === true && context.quoted !== true
        && /\.[a-zA-Z0-9]+$/u.test(code) && !isSafeLinkTarget(code)) {
        const description = input.slice(close + run);
        if (description.trim().length > 0) context.collector?.writing?.push({
          kind: "file-description", subject: code, text: description, line: lineAt(close + run),
        });
      }
      nodes.push({ type: "code", code });
      i = close + run;
      continue;
    }

    // Strikethrough: ~~...~~
    if (ch === "~" && input[i + 1] === "~") {
      const close = findClosingMarker(input, i + 2, "~~");
      if (close !== -1) {
        flushText();
        nodes.push({ type: "strike", children: scanInline(input.slice(i + 2, close), inlineContext, lineAt(i + 2)) });
        i = close + 2;
        continue;
      }
    }

    // Bold: **...**
    if (ch === "*" && input[i + 1] === "*") {
      const close = findClosingMarker(input, i + 2, "**");
      if (close !== -1) {
        flushText();
        nodes.push({ type: "bold", children: scanInline(input.slice(i + 2, close), inlineContext, lineAt(i + 2)) });
        i = close + 2;
        continue;
      }
    }

    // Italic: *...* (single). Avoid matching the second * of a bold pair.
    if (ch === "*" && input[i + 1] !== "*") {
      const close = findClosingMarker(input, i + 1, "*");
      if (close !== -1) {
        flushText();
        nodes.push({ type: "italic", children: scanInline(input.slice(i + 1, close), inlineContext, lineAt(i + 1)) });
        i = close + 1;
        continue;
      }
    }

    // Link: [text](destination "title"), [text][label], [label][] or
    // [label] (a reference link names a definition of this document).
    if (ch === "[") {
      const textClose = closingBracket(input, i);
      if (textClose !== -1) {
        const linkText = input.slice(i + 1, textClose);
        if (input[textClose + 1] === "(") {
          const inline = inlineDestination(input, textClose + 1);
          if (inline !== undefined) {
            flushText();
            pushLink(inline.destination, linkText, i, i + 1, true);
            i = inline.end;
            continue;
          }
        } else {
          const full = input[textClose + 1] === "[" ? input.indexOf("]", textClose + 2) : -1;
          const label = full === -1 ? linkText : input.slice(textClose + 2, full) || linkText;
          const destination = context.definitions.get(normalizeLabel(context.collector?.htmlDiscovery?.restore(label) ?? label));
          if (destination !== undefined) {
            flushText();
            pushLink(destination, linkText, i, i + 1, false);
            i = (full === -1 ? textClose : full) + 1;
            continue;
          }
        }
      }
    }

    // Bare URL autolink (only at a word boundary, so "xhttp://" is not a link).
    if ((ch === "h" || ch === "H") && (i === 0 || /[\s(<]/.test(input[i - 1]!))) {
      AUTOLINK_RE.lastIndex = i;
      const m = AUTOLINK_RE.exec(input);
      if (m !== null) {
        const raw = m[0].replace(AUTOLINK_TRAIL, "");
        if (raw.length > 0 && isSafeLinkTarget(raw)) {
          flushText();
          collect(raw, i);
          nodes.push({ type: "link", href: safeHref(raw), children: [{ type: "text", text: raw }] });
          emitOpaque(i);
          i += raw.length;
          continue;
        }
      }
    }

    appendText(ch, i);
    i += 1;
  }

  flushText();
  return nodes;
}

/**
 * Find the next `marker` whose preceding char is not whitespace (so `** **`
 * is not emphasis). Returns -1 when there is none — the caller then renders
 * the opener literally, which is what makes streaming safe.
 */
function findClosingMarker(input: string, start: number, marker: string): number {
  let at = start;
  while (at < input.length) {
    if (input[at] === "\\" && input[at + 1] !== undefined && ESCAPABLE.test(input[at + 1]!)) {
      at += 2;
      continue;
    }
    // A literal code word cannot close the surrounding emphasis. Both scans
    // use the same exact-run owner and retain unmatched backticks as text.
    if (input[at] === "`") {
      const run = backtickRun(input, at);
      const close = closingBacktickRun(input, at, run);
      at = close === -1 ? at + run : close + run;
      continue;
    }
    if (input.startsWith(marker, at)) {
      const previous = input[at - 1];
      if (previous !== " " && previous !== "\t" && previous !== "\n" && previous !== undefined) return at;
      at += marker.length;
    } else at += 1;
  }
  return -1;
}

// ── Block parsers ───────────────────────────────────────────────────────────

const FENCE_RE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^( {0,3})(#{1,6})(?:[ \t]+(.*?))?[ \t]*$/;
const HR_RE = /^[ \t]{0,3}([-*_])(?:[ \t]*\1){2,}[ \t]*$/;
const BLOCKQUOTE_RE = /^[ \t]{0,3}>[ \t]?(.*)$/;
const UL_RE = /^([ \t]*)([-*+])[ \t]+(.*)$/;
const OL_RE = /^([ \t]*)(\d{1,9})[.)][ \t]+(.*)$/;
/** A table delimiter row: `| --- | :--: |` (the row that MAKES it a table). */
const TABLE_DELIM_RE = /^[ \t]{0,3}\|?[ \t]*:?-+:?[ \t]*(\|[ \t]*:?-+:?[ \t]*)*\|?[ \t]*$/;

/** A fence records its full chosen width; a shorter run cannot close it. */
function matchFenceLine(line: string): { lang: string; marker: string } | null {
  const found = FENCE_RE.exec(line);
  return found === null ? null : { marker: found[1]!, lang: found[2]!.trim() };
}

/** Both rendering and reference extraction use the same closing-fence law. */
function closesFence(opening: string, candidate: { marker: string; lang: string } | null): boolean {
  return candidate !== null && candidate.marker[0] === opening[0]
    && candidate.marker.length >= opening.length && candidate.lang === "";
}

/** Strip the four indentation columns that establish a literal code block. */
function indentedCodeLine(line: string): string | null {
  let columns = 0;
  let offset = 0;
  while (offset < line.length && columns < 4) {
    if (line[offset] === " ") columns += 1;
    else if (line[offset] === "\t") columns += 4 - columns % 4;
    else return null;
    offset += 1;
  }
  return columns < 4 ? null : line.slice(offset);
}

function indentWidth(line: string): number {
  let n = 0;
  while (n < line.length && (line[n] === " " || line[n] === "\t")) n += 1;
  return n;
}

/** A reference definition line: `[label]: destination "optional title"` (up to three spaces of indent). */
const DEFINITION_RE = /^ {0,3}\[([^\]]+)\]:[ \t]*(<[^>\n]*>|\S+)(?:[ \t]+(?:"[^"]*"|'[^']*'|\([^)]*\)))?[ \t]*$/;

/**
 * The document's reference definitions (label → destination, the first
 * definition of a label wins) and the lines that hold them: a definition
 * starts a block (after a blank line, a heading, a rule, another definition
 * or the start), never inside a fenced code block.
 */
function collectDefinitions(lines: readonly string[]): Readonly<{ definitions: ReadonlyMap<string, string>; lines: ReadonlySet<number>; at: ReadonlyMap<number, string> }> {
  const definitions = new Map<string, string>();
  const held = new Set<number>();
  const at = new Map<number, string>();
  let fence: string | undefined;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const marker = matchFenceLine(line);
    if (fence !== undefined) {
      if (closesFence(fence, marker)) fence = undefined;
      continue;
    }
    if (marker !== null) {
      fence = marker.marker;
      continue;
    }
    const previous = i === 0 ? "" : lines[i - 1]!;
    const startsBlock = previous.trim() === "" || held.has(i - 1) || HEADING_RE.test(previous) || HR_RE.test(previous);
    const match = startsBlock ? DEFINITION_RE.exec(line) : null;
    if (match === null) continue;
    const raw = match[2]!;
    const destination = unescapeText(raw.startsWith("<") ? raw.slice(1, -1) : raw);
    const label = normalizeLabel(match[1]!);
    if (!definitions.has(label)) definitions.set(label, destination);
    held.add(i);
    at.set(i, destination);
  }
  return { definitions, lines: held, at };
}

export function parseProse(src: string): readonly MdBlock[] {
  const lines = src.split("\n");
  const found = collectDefinitions(lines);
  return scanBlocks(lines, 0, lines.length, { definitions: found.definitions }, 0, found.lines);
}

/**
 * Parse with the size cap applied (the renderer's budget, its own setting).
 * `overLimit` is true when the document was too large to parse and `blocks`
 * is therefore the source as ONE plain paragraph — the caller must say so on
 * screen rather than pretending the prose had no structure.
 */
export function parseProseBounded(
  src: string,
  maxChars: number,
): Readonly<{ blocks: readonly MdBlock[]; overLimit: boolean }> {
  if (src.length > maxChars) {
    return { blocks: [{ type: "paragraph", children: [{ type: "text", text: src }] }], overLimit: true };
  }
  return { blocks: parseProse(src), overLimit: false };
}

/** One link destination or code span the document holds, with the 1-based line it starts on. */
export type MarkdownLink = Readonly<{ target: string; line: number }>;
export type MarkdownCodeSpan = Readonly<{ text: string; line: number }>;
/** Author-owned text from this grammar; literal code and quoted blocks are absent. */
export type MarkdownWritingSpan = Readonly<{
  text: string;
  line: number;
  kind: "prose" | "label" | "file-description";
  subject?: string;
  sentenceStart?: true;
  /** One visible paragraph, heading, list item or cell across formatting and soft wraps. */
  unit?: string;
  /** A literal inline word occupies grammar without publishing its bytes. */
  opaque?: true;
}>;

/**
 * THE EXTRACTION, through the same grammar the renderer parses with: every
 * link destination the document holds — inline (`[t](dest "title")`,
 * `[t](<dest with spaces>)`), image, autolink, reference link and reference
 * definition (`[label]: dest`) — and every code span, each with its line.
 * Code (spans and fenced blocks) is never a link: what a reader sees as code
 * the checks never judge as one. Destinations are spelled as written, with
 * their backslash escapes resolved.
 */
export function extractMarkdown(src: string): Readonly<{ links: readonly MarkdownLink[]; codeSpans: readonly MarkdownCodeSpan[] }> {
  const lines = src.split("\n");
  const found = collectDefinitions(lines);
  const collector: Collector = { links: [], codeSpans: [] };
  for (const [index, destination] of found.at) collector.links.push({ target: destination, line: index + 1 });
  scanBlocks(lines, 0, lines.length, { definitions: found.definitions, collector }, 0, found.lines);
  const byLine = <T extends { line: number }>(items: T[]): readonly T[] => Object.freeze(items.map((item) => Object.freeze({ ...item })).sort((left, right) => left.line - right.line));
  return Object.freeze({ links: byLine(collector.links), codeSpans: byLine(collector.codeSpans) });
}

/** Collect writing through the renderer's existing block and inline grammar. */
export function extractMarkdownWriting(src: string): readonly MarkdownWritingSpan[] {
  return collectMarkdownWriting(src);
}

function collectMarkdownWriting(src: string, htmlDiscovery?: Collector["htmlDiscovery"]): readonly MarkdownWritingSpan[] {
  const lines = src.split("\n");
  const found = collectDefinitions((htmlDiscovery?.originalSource ?? src).split("\n"));
  const collector: Collector = { links: [], codeSpans: [], writing: [], writingState: { nextUnit: 0, ignoredLines: new Set() }, ...(htmlDiscovery === undefined ? {} : { htmlDiscovery }) };
  scanBlocks(lines, 0, lines.length, { definitions: found.definitions, collector }, 0, found.lines);
  const joined: MarkdownWritingSpan[] = [];
  const positions = new Map<string, number>();
  for (const span of collector.writing!) {
    if (span.unit === undefined) { joined.push(span); continue; }
    const key = `${span.unit}:${span.line}:${span.kind}`;
    if (span.opaque === true) { positions.delete(key); joined.push(span); continue; }
    const at = positions.get(key);
    if (at === undefined) { positions.set(key, joined.length); joined.push(span); }
    else {
      const previous = joined[at]!;
      joined[at] = { ...previous, text: previous.text + span.text,
        ...(previous.sentenceStart === true || span.sentenceStart === true ? { sentenceStart: true as const } : {}) };
    }
  }
  return Object.freeze(joined.map((span) => Object.freeze(span)).sort((a, b) => a.line - b.line));
}


/**
 * Source-aligned HTML/Liquid discovery through this Markdown grammar. Only
 * non-authored or escaped opening characters are blanked; every other UTF-16
 * position and every line ending stays original. This is input to a native
 * markup parser, not the text judged by the writing policy.
 */
export function markdownHtmlDiscoverySource(source: string): string {
  const openings: { at: number; marker: string; original: string }[] = [];
  const masked = new Set<number>();
  const occupied = new Set(source);
  let markerPoint = 0xe000;
  while (markerPoint <= 0x10fffd && occupied.has(String.fromCodePoint(markerPoint))) markerPoint += markerPoint === 0xf8ff ? 0xf0000 - 0xf8ff : 1;
  if (markerPoint > 0x10fffd) throw new RangeError("Markdown discovery marker space exhausted");
  const delimiter = String.fromCodePoint(markerPoint);
  const originals = new Map<string, string>();
  const angleAutolink = new RegExp(AUTOLINK_RE.source, "iy");
  const probe: string[] = [];
  for (let at = 0; at < source.length; at += 1) {
    const char = source[at]!;
    const next = source[at + 1];
    const html = char === "<";
    const liquid = char === "{" && (next === "{" || next === "%");
    if (!html && !liquid) continue;
    if (html) {
      angleAutolink.lastIndex = at + 1;
      const angleLink = angleAutolink.exec(source);
      const completeLink = angleLink !== null && source[at + 1 + angleLink[0].length] === ">" && isSafeLinkTarget(angleLink[0]);
      if (next === undefined || !/[A-Za-z/!?]/u.test(next) || completeLink) {
        masked.add(at);
        continue;
      }
    }
    const marker = `${delimiter}${openings.length.toString(36)}${delimiter}`;
    const original = next!;
    openings.push({ at, marker, original });
    originals.set(marker, original);
  }
  if (openings.length === 0 && masked.size === 0) return source;
  const replacement = new Map(openings.map((opening) => [opening.at + 1, opening.marker]));
  for (let at = 0; at < source.length; at += 1) probe.push(replacement.get(at) ?? source[at]!);
  const markerAt = (value: string, at: number): string | undefined => {
    if (!value.startsWith(delimiter, at)) return undefined;
    const end = value.indexOf(delimiter, at + delimiter.length);
    if (end === -1) return undefined;
    const marker = value.slice(at, end + delimiter.length);
    return originals.has(marker) ? marker : undefined;
  };
  const restore = (value: string): string => {
    let restored = "";
    for (let at = 0; at < value.length;) {
      const marker = markerAt(value, at);
      if (marker === undefined) { restored += value[at]!; at += 1; }
      else { restored += originals.get(marker)!; at += marker.length; }
    }
    return restored;
  };
  const escaped = new Set<string>();
  const authored = new Set<string>();
  for (const span of collectMarkdownWriting(probe.join(""), { originalSource: source, restore, markerAt, escaped })) {
    if (span.kind === "file-description" || span.opaque === true) continue;
    for (let at = span.text.indexOf(delimiter); at !== -1;) {
      const marker = markerAt(span.text, at);
      if (marker !== undefined) authored.add(marker);
      at = span.text.indexOf(delimiter, at + (marker?.length ?? delimiter.length));
    }
  }
  for (const opening of openings) if (!authored.has(opening.marker) || escaped.has(opening.marker)) masked.add(opening.at);
  return Array.from({ length: source.length }, (_, at) => masked.has(at) ? " " : source[at]!).join("");
}

/** Structural boundaries shared by paragraphs and a list item's opening paragraph. */
function interruptsParagraph(line: string): boolean {
  if (indentedCodeLine(line) !== null) return false;
  return matchFenceLine(line) !== null || HR_RE.test(line) || HEADING_RE.test(line)
    || BLOCKQUOTE_RE.test(line) || UL_RE.test(line) || OL_RE.test(line);
}

function scanBlocks(
  lines: readonly string[],
  start: number,
  end: number,
  context: InlineContext,
  lineOffset: number,
  definitionLines: ReadonlySet<number> = new Set(),
): readonly MdBlock[] {
  const blocks: MdBlock[] = [];
  let i = start;
  const lineOf = (index: number): number => lineOffset + index + 1;

  while (i < end) {
    const line = lines[i]!;
    if (definitionLines.has(i)) {
      i += 1;
      continue;
    }

    if (line.trim() === "") {
      i += 1;
      continue;
    }

    // Indented code starts only at a block boundary. A paragraph's indented
    // soft wraps remain inside that paragraph, as the block loop never sees them.
    if (indentedCodeLine(line) !== null) {
      const codeLines: string[] = [];
      while (i < end) {
        if (lines[i]!.trim() === "") {
          let next = i + 1;
          while (next < end && lines[next]!.trim() === "") next += 1;
          if (next < end && indentedCodeLine(lines[next]!) !== null) { codeLines.push(""); i += 1; continue; }
          break;
        }
        const content = indentedCodeLine(lines[i]!);
        if (content === null) break;
        codeLines.push(content);
        i += 1;
      }
      blocks.push({ type: "code", lang: "", code: codeLines.join("\n") });
      continue;
    }

    // Fenced code block. The closing fence must use the same marker family,
    // so a ``` block can contain ~~~ and vice versa.
    const fence = matchFenceLine(line);
    if (fence !== null) {
      const lang = fence.lang;
      i += 1;
      const codeLines: string[] = [];
      let closed = false;
      while (i < end) {
        const close = matchFenceLine(lines[i]!);
        if (closesFence(fence.marker, close)) {
          closed = true;
          i += 1;
          break;
        }
        codeLines.push(lines[i]!);
        i += 1;
      }
      blocks.push({ type: "code", lang, code: codeLines.join("\n") });
      if (!closed) break;
      continue;
    }

    // HR before list: "---" is a rule, "- x" is a list item.
    if (HR_RE.test(line)) {
      blocks.push({ type: "hr" });
      i += 1;
      continue;
    }

    const h = HEADING_RE.exec(line);
    if (h !== null && h[2] !== undefined) {
      const level = h[2].length as 1 | 2 | 3 | 4 | 5 | 6;
      const text = (h[3] ?? "").replace(/#{0,}\s*$/, "").trim();
      blocks.push({ type: "heading", level, children: scanInline(text, { ...context, writingKind: "label" }, lineOf(i)) });
      i += 1;
      continue;
    }

    if (BLOCKQUOTE_RE.test(line)) {
      const quoteStart = i;
      const quoteLines: string[] = [];
      while (i < end && BLOCKQUOTE_RE.test(lines[i]!)) {
        const m = BLOCKQUOTE_RE.exec(lines[i]!);
        quoteLines.push(m![1] ?? "");
        i += 1;
      }
      const alert = /^\[!(?:NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]$/u.test((quoteLines[0] ?? "").trim());
      if (alert) context.collector?.writingState?.ignoredLines.add(lineOf(quoteStart));
      blocks.push({ type: "blockquote", children: scanBlocks(quoteLines, 0, quoteLines.length,
        { ...context, quoted: context.quoted === true || !alert }, lineOffset + quoteStart) });
      continue;
    }

    // Table: a header row followed by a delimiter row. Both are required —
    // a line with pipes alone stays a paragraph (no invented structure).
    if (
      tableHeader(line, i + 1 < end ? lines[i + 1] : undefined) !== null
    ) {
      const table = parseTable(lines, i, end, context, lineOffset);
      if (table !== null) {
        blocks.push(table.block);
        i = table.next;
        continue;
      }
    }

    if (UL_RE.test(line) || OL_RE.test(line)) {
      const ordered = OL_RE.test(line);
      const result = scanList(lines, i, end, ordered, context, lineOffset);
      blocks.push({ type: "list", ordered, items: result.items });
      i = result.next;
      continue;
    }

    // Paragraph: consecutive non-blank, non-special lines.
    const paraStart = i;
    const paraLines: string[] = [line];
    i += 1;
    while (
      i < end &&
      lines[i]!.trim() !== "" &&
      !interruptsParagraph(lines[i]!) &&
      !definitionLines.has(i)
    ) {
      paraLines.push(lines[i]!);
      i += 1;
    }
    blocks.push({ type: "paragraph", children: scanInline(paraLines.join("\n"), context, lineOf(paraStart)) });
  }

  return blocks;
}

/** Split a table row on unescaped pipes, dropping the optional outer pipes. */
function splitRow(line: string): string[] {
  const cells: string[] = [];
  let cur = "";
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i]!;
    if (ch === "\\" && line[i + 1] === "|") {
      cur += "|";
      i += 1;
      continue;
    }
    if (ch === "|") {
      cells.push(cur);
      cur = "";
      continue;
    }
    cur += ch;
  }
  cells.push(cur);
  if (cells.length > 0 && cells[0]!.trim() === "") cells.shift();
  if (cells.length > 0 && cells[cells.length - 1]!.trim() === "") cells.pop();
  return cells.map((c) => c.trim());
}

function alignOf(spec: string): CellAlign {
  const s = spec.trim();
  const left = s.startsWith(":");
  const right = s.endsWith(":");
  if (left && right) return "center";
  if (right) return "right";
  if (left) return "left";
  return "none";
}


/** The existing table grammar's complete header validation, without collection effects. */
function tableHeader(line: string, delimiter: string | undefined): Readonly<{ header: string[]; align: CellAlign[] }> | null {
  if (!line.includes("|") || delimiter === undefined || !TABLE_DELIM_RE.test(delimiter) || !delimiter.includes("-")) return null;
  const header = splitRow(line);
  const align = splitRow(delimiter).map(alignOf);
  if (header.length === 0 || align.length === 0 || align.length !== header.length) return null;
  return { header, align };
}

function parseTable(
  lines: readonly string[],
  start: number,
  end: number,
  context: InlineContext,
  lineOffset: number,
): Readonly<{ block: MdBlock; next: number }> | null {
  const shape = tableHeader(lines[start]!, start + 1 < end ? lines[start + 1] : undefined);
  if (shape === null) return null;
  const { header, align } = shape;

  const rows: (readonly InlineNode[])[][] = [];
  let i = start + 2;
  while (i < end) {
    const line = lines[i]!;
    if (line.trim() === "" || !line.includes("|")) break;
    const cells = splitRow(line);
    // Render exactly the cells the row has: short rows are NOT padded with
    // invented empties beyond the column count, long rows are not clipped.
    const rowLine = lineOffset + i + 1;
    rows.push(cells.map((c) => scanInline(c, { ...context, tableValue: true }, rowLine)));
    i += 1;
  }

  return {
    block: {
      type: "table",
      align,
      header: header.map((c) => scanInline(c, { ...context, writingKind: "label" }, lineOffset + start + 1)),
      rows,
    },
    next: i,
  };
}

function scanList(
  lines: readonly string[],
  start: number,
  end: number,
  ordered: boolean,
  context: InlineContext,
  lineOffset: number,
): Readonly<{ items: readonly MdListItem[]; next: number }> {
  const items: MdListItem[] = [];
  let i = start;

  while (i < end) {
    const line = lines[i]!;
    const marker = ordered ? OL_RE.exec(line) : UL_RE.exec(line);
    if (marker === null) {
      if (line.trim() === "") {
        let peek = i + 1;
        while (peek < end && lines[peek]!.trim() === "") peek += 1;
        if (peek < end) {
          const nextMarker = ordered ? OL_RE.exec(lines[peek]!) : UL_RE.exec(lines[peek]!);
          if (nextMarker !== null) {
            i = peek;
            continue;
          }
        }
        break;
      }
      const lastItem = items[items.length - 1];
      if (lastItem !== undefined && isLazyContinuation(line)) {
        const sub = collectIndentedRun(lines, i, end, 2, context, lineOffset);
        items[items.length - 1] = {
          ...lastItem,
          subBlocks: [...lastItem.subBlocks, ...sub.blocks],
        };
        i = sub.next;
        continue;
      }
      break;
    }

    const indent = marker[1]!.length;
    const content = marker[3] ?? "";
    const itemStart = i;
    const contentCol = indent + (ordered ? marker[2]!.length + 2 : 2);
    const paragraph = [content.trim()];
    i += 1;
    // A soft wrap continues the item's visible sentence. A blank or a real
    // child block starts a separate unit and remains with the block parser.
    while (i < end && lines[i]!.trim() !== "" && indentWidth(lines[i]!) >= contentCol) {
      const continuation = lines[i]!.slice(contentCol);
      const next = i + 1 < end && indentWidth(lines[i + 1]!) >= contentCol ? lines[i + 1]!.slice(contentCol) : undefined;
      if (interruptsParagraph(continuation) || tableHeader(continuation, next) !== null) break;
      paragraph.push(continuation);
      i += 1;
    }
    items.push({ children: scanInline(paragraph.join("\n"), { ...context, fileDescription: true }, lineOffset + itemStart + 1), subBlocks: [] });
    while (i < end) {
      const cont = lines[i]!;
      if (cont.trim() === "") {
        let peek = i + 1;
        while (peek < end && lines[peek]!.trim() === "") peek += 1;
        if (peek < end && indentWidth(lines[peek]!) >= contentCol) {
          i = peek;
          continue;
        }
        break;
      }
      if (indentWidth(cont) >= contentCol) {
        const sub = collectIndentedRun(lines, i, end, contentCol, context, lineOffset);
        items[items.length - 1] = {
          ...items[items.length - 1]!,
          subBlocks: [...items[items.length - 1]!.subBlocks, ...sub.blocks],
        };
        i = sub.next;
        continue;
      }
      break;
    }
  }

  return { items, next: i };
}

function isLazyContinuation(line: string): boolean {
  return indentWidth(line) >= 2 && line.trim() !== "";
}

function collectIndentedRun(
  lines: readonly string[],
  start: number,
  end: number,
  minIndent: number,
  context: InlineContext,
  lineOffset: number,
): Readonly<{ blocks: readonly MdBlock[]; next: number }> {
  const subLines: string[] = [];
  let i = start;
  while (i < end) {
    const line = lines[i]!;
    if (line.trim() === "") {
      let peek = i + 1;
      while (peek < end && lines[peek]!.trim() === "") peek += 1;
      if (peek < end && indentWidth(lines[peek]!) >= minIndent) {
        subLines.push("");
        i += 1;
        continue;
      }
      break;
    }
    if (indentWidth(line) >= minIndent) {
      subLines.push(line.slice(minIndent));
      i += 1;
      continue;
    }
    break;
  }
  return { blocks: scanBlocks(subLines, 0, subLines.length, context, lineOffset + start), next: i };
}
