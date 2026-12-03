/** Locates authored display text in structured metadata without treating identifiers or example payloads as prose. */
import { parseFragment } from "parse5";
import { CST, isAlias, isMap, isScalar, isSeq, LineCounter, parseAllDocuments, type Scalar } from "yaml";
import { extractMarkdownWriting } from "../../../shared/markdown.ts";
import type { WritingSpan } from "../../../shared/writing/policy.ts";

type Kind = "prose" | "label";
type Key = string | number;
type Context = Readonly<{ path: string; issueForm: boolean; action: boolean; devcontainer: boolean; workflow: boolean }>;
const DATA_EXTENSIONS = /\.(?:json|ya?ml)$/iu;
const CITATION_PATH = /(?:^|\/)CITATION\.cff$/u;
const TRANSLATION_PATH = /(?:^|\/)(?:i18n|l10n|locale|locales|translations)(?:\/|$)/iu;
const COPY_SCOPES = new Set([
  "examples", "example", "default", "enum", "const", "fixtures", "fixture", "samples", "sample",
  "snapshots", "snapshot", "payload", "payloads", "request", "response", "messages", "transcript",
  "transcripts", "history", "translations", "locales", "i18n", "headers", "env", "scripts", "args",
  "run", "command", "commandsraw", "required_status_checks", "requiredchecks", "check_runs", "check_suites",
  "input", "output", "content", "data", "copy", "copies", "quoted", "quotes", "checks", "contexts",
]);
const SCHEMA_MAPS = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas"]);
const SCHEMA_VALUES = new Set(["items", "additionalProperties", "unevaluatedProperties", "contains", "propertyNames", "not", "if", "then", "else"]);
const SCHEMA_ARRAYS = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const FORMAT = /\$\{|\{\{|\}\}|%[-+# 0-9.]*[sdifoOxXuc]|\{[A-Za-z_][\w.:-]*\}/u;
const URL_ONLY = /^(?:https?:|mailto:|file:|urn:|\.\.?\/|\/)[^\s]+$/iu;
const IDENTIFIER_ONLY = /^(?:[\w.-]*[_/][\w./-]*|--[\w-]+|[a-z][A-Za-z0-9]*[A-Z][A-Za-z0-9]*)$/u;

function ownString(node: unknown, key: string): string | undefined {
  if (!isMap(node)) return undefined;
  for (let i = node.items.length - 1; i >= 0; i -= 1) {
    const pair = node.items[i]!;
    if (isScalar(pair.key) && pair.key.value === key) return isScalar(pair.value) && typeof pair.value.value === "string" ? pair.value.value : undefined;
  }
  return undefined;
}

function keyOf(node: unknown): string | undefined {
  return isScalar(node) && typeof node.value === "string" ? node.value : undefined;
}

function ownNode(node: unknown, key: string): unknown {
  if (!isMap(node)) return undefined;
  for (let i = node.items.length - 1; i >= 0; i -= 1) if (keyOf(node.items[i]!.key) === key) return node.items[i]!.value;
  return undefined;
}

function context(path: string): Context {
  const normalized = path.replaceAll("\\", "/").toLowerCase();
  return {
    path: normalized,
    workflow: /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/u.test(normalized),
    issueForm: /(?:^|\/)\.github\/issue_template\/[^/]+\.(?:json|ya?ml)$/u.test(normalized),
    action: /(?:^|\/)(?:action|action\.metadata)\.ya?ml$/u.test(normalized),
    devcontainer: /(?:^|\/)(?:\.devcontainer\/[^/]+|devcontainer)\.json$/u.test(normalized),
  };
}

function preservedDocument(c: Context, node: unknown): boolean {
  if (c.workflow) return false; // Workflow filenames and machine keys are not locale declarations.
  if (TRANSLATION_PATH.test(c.path) || /(?:^|\/)\.vscode\/tasks\.json$/u.test(c.path)) return true;
  const languageSuffix = c.path.match(/\.([a-z]{2,3}(?:[-_][a-z0-9]{2,8})?)\.(?:json|ya?ml)$/u)?.[1];
  if (languageSuffix && !/^en(?:[-_]|$)/u.test(languageSuffix)) return true;
  const language = ownString(node, "locale") ?? ownString(node, "lang") ?? ownString(node, "language");
  if (language && /^[a-z]{2,3}(?:[-_][a-z0-9]{2,8})*$/iu.test(language) && !/^en(?:[-_]|$)/iu.test(language)) return true;
  return ownString(node, "apiVersion") !== undefined && ownString(node, "kind") !== undefined;
}

type PhysicalPart = Readonly<{ line: number; text: string }>;

/** Ask the actual YAML scalar resolver to decode with inert line markers, then
 * prove removing them reproduces the original AST value exactly. No quoting,
 * escape or block-fold grammar is reimplemented here. */
function physicalParts(source: string, node: Scalar<string>, lines: LineCounter): readonly PhysicalPart[] {
  const token = node.srcToken;
  if (!token || !node.range || !(token.type === "block-scalar" || token.type === "scalar" || token.type === "single-quoted-scalar" || token.type === "double-quoted-scalar")) throw new SyntaxError("Structured writing value has no scalar source token");
  const block = token.type === "block-scalar";
  const quoted = token.type === "single-quoted-scalar" || token.type === "double-quoted-scalar";
  const offset = block ? token.offset + CST.stringify(token).length - token.source.length : token.offset;
  if (source.slice(offset, offset + token.source.length) !== token.source) throw new SyntaxError("Structured writing scalar source does not match its range");
  let marker = "\uE000BWLINE";
  while (token.source.includes(marker) || node.value.includes(marker)) marker += "X";
  const origins: number[] = [];
  let cursor = 0;
  const tagged = token.source.split(/(\r\n|\n|\r)/u).map((part, index, all) => {
    const originalOffset = cursor;
    cursor += part.length;
    if (index % 2 === 1) return part;
    const opening = quoted && index === 0 ? 1 : 0;
    const closing = quoted && index === all.length - 1 ? 1 : 0;
    const indent = /^[ \t]*/u.exec(part.slice(opening, part.length - closing))![0].length;
    const at = opening + indent;
    if (!part.slice(at, part.length - closing).trim()) return part;
    const id = origins.push(lines.linePos(offset + originalOffset + at).line) - 1;
    return part.slice(0, at) + marker + id + "\uE001" + part.slice(at);
  }).join("");
  const resolved = CST.resolveAsScalar({ ...token, source: tagged }, true, () => { throw new SyntaxError("Structured writing scalar could not be located"); });
  if (!resolved) throw new SyntaxError("Structured writing scalar could not be resolved");
  const markerPattern = new RegExp(marker + "(\\d+)\uE001", "gu");
  const parts: PhysicalPart[] = [];
  let start = 0;
  let line = lines.linePos(offset).line;
  let leading = "";
  for (const match of resolved.value.matchAll(markerPattern)) {
    const text = leading + resolved.value.slice(start, match.index);
    // The marker follows indentation. Keep that indentation on its own line,
    // including the extra spaces that the Markdown owner treats as code.
    const indent = /[ \t]*$/u.exec(text)![0];
    const previous = text.slice(0, text.length - indent.length);
    if (previous) parts.push({ line, text: previous });
    leading = indent;
    line = origins[Number(match[1])]!;
    start = match.index! + match[0].length;
  }
  const last = leading + resolved.value.slice(start);
  if (last) parts.push({ line, text: last });
  if (parts.map(part => part.text).join("") !== node.value) throw new SyntaxError("Structured writing scalar line mapping changed its value");
  return parts;
}

/** Opaque GitHub expression boundaries are excluded, never evaluated or rewritten.
 * Single-quoted expression strings use doubled apostrophes; closing braces in
 * those strings do not terminate an interpolation. */
function githubStaticText(value: string): string | undefined {
  let start = 0;
  let out = "";
  for (;;) {
    const opening = value.indexOf("${{", start);
    if (opening < 0) return out + value.slice(start);
    out += value.slice(start, opening);
    let cursor = opening + 3;
    let quoted = false;
    while (cursor < value.length) {
      if (value[cursor] === "'") {
        if (quoted && value[cursor + 1] === "'") { cursor += 2; continue; }
        quoted = !quoted;
      } else if (!quoted && value.startsWith("}}", cursor)) break;
      cursor += 1;
    }
    // Functional interpolation validation belongs to the workflow owner. An
    // uncertain boundary may also be a copied code example, so omit this scalar.
    if (cursor === value.length) return undefined;
    const expression = value.slice(opening, cursor + 2);
    // Preserve physical lines and keep an opaque boundary between static words.
    out += "\uFFFC" + expression.slice(1).replace(/[^\r\n]/gu, " ");
    start = cursor + 2;
  }
}

function scalarSpans(source: string, node: Scalar<string>, lines: LineCounter, kind: Kind, lineOffset: number): readonly WritingSpan[] {
  const whole = node.value.trim();
  if (!/[A-Za-z]{2}/u.test(whole) || URL_ONLY.test(whole) || IDENTIFIER_ONLY.test(whole)) return [];
  const parts = physicalParts(source, node, lines);
  let physicalText = "";
  const origins: number[] = [parts[0]?.line ?? lines.linePos(node.range![0]).line];
  const separators = [""];
  for (const part of parts) {
    if (physicalText && !physicalText.endsWith("\n")) { physicalText += "\n"; origins.push(part.line); separators.push(""); }
    else origins[origins.length - 1] = part.line;
    for (const char of part.text) {
      physicalText += char;
      if (char === "\n") { origins.push(part.line); separators.push("\n"); }
    }
  }
  const authored = githubStaticText(physicalText);
  if (authored === undefined || !/[A-Za-z]{2}/u.test(authored) || FORMAT.test(authored)) return [];
  if (authored.includes("<") && parseFragment(authored).childNodes.some(node => "tagName" in node)) return [];
  const previousUnitLine = new Map<string, number>();
  return extractMarkdownWriting(authored).flatMap(span => {
    const previous = span.unit === undefined ? undefined : previousUnitLine.get(span.unit);
    const separator = previous === undefined ? "" : separators.slice(previous, span.line).join("");
    const boundary = previous === undefined ? "" : "\n".repeat(Math.max(0, span.line - previous));
    const contents = boundary && span.text.startsWith(boundary) ? span.text.slice(boundary.length) : span.text;
    const opaque = "opaque" in span && span.opaque === true;
    const text = opaque ? "" : separator + contents;
    const line = origins[span.line - 1];
    if (line === undefined) throw new SyntaxError("Structured writing line is outside its scalar source");
    if (span.unit !== undefined) previousUnitLine.set(span.unit, span.line);
    return [{ line: line + lineOffset, text, kind, decoded: true as const, ...(opaque ? { opaque: true as const } : {}), ...(span.unit ? { unit: `data:${node.range![0]}:${span.unit}` } : {}), ...(kind === "prose" && span.sentenceStart ? { sentenceStart: true as const } : {}) }];
  });
}

function schemaObject(node: unknown, c: Context): boolean {
  return /(?:^|\/)(?:schemas?\/|[^/]*\.schema\.json$)/u.test(c.path)
    || /json-schema/iu.test(ownString(node, "$schema") ?? "");
}

function collect(source: string, root: unknown, c: Context, lineOffset: number, lines: LineCounter): readonly WritingSpan[] {
  if (preservedDocument(c, root)) return [];
  const spans: WritingSpan[] = [];
  const add = (node: unknown, kind: Kind): void => {
    if (!isScalar(node) || typeof node.value !== "string" || (node.tag && node.tag !== "tag:yaml.org,2002:str")) return;
    spans.push(...scalarSpans(source, node as Scalar<string>, lines, kind, lineOffset));
  };
  const schema = (node: unknown): void => {
    if (!isMap(node)) return;
    for (const pair of node.items) {
      const key = keyOf(pair.key);
      if (key === "title") add(pair.value, "label");
      else if (key === "description") add(pair.value, "prose");
      else if (key && SCHEMA_MAPS.has(key) && isMap(pair.value)) for (const child of pair.value.items) schema(child.value);
      else if (key && SCHEMA_VALUES.has(key)) {
        if (isSeq(pair.value)) for (const child of pair.value.items) schema(child);
        else schema(pair.value);
      } else if (key && SCHEMA_ARRAYS.has(key) && isSeq(pair.value)) for (const child of pair.value.items) schema(child);
    }
  };
  const walk = (node: unknown, path: readonly Key[], formType?: string): void => {
    if (isAlias(node)) return;
    if (isSeq(node)) {
      node.items.forEach((child, index) => walk(child, [...path, index], formType));
      return;
    }
    if (!isMap(node)) return;
    const control = c.issueForm && path[0] === "body" && path.length === 2 ? ownString(node, "type") : formType;
    const formAttributes = c.issueForm && path.length === 3 && path[0] === "body" && typeof path[1] === "number" && path[2] === "attributes";
    for (const pair of node.items) {
      const key = keyOf(pair.key);
      if (key === undefined || COPY_SCOPES.has(key.toLowerCase())) continue;
      if (key === "title" && c.issueForm && path.length === 0) continue; // Functional issue-title prefill.
      if (key === "title" || key === "label") add(pair.value, "label");
      else if (key === "description" || key === "help") add(pair.value, "prose");
      else if (key === "name" && ((c.issueForm && (path.length === 0 || path[0] === "contact_links")) || (c.action && path.length === 0) || (c.devcontainer && path.length === 0))) add(pair.value, "label");
      else if (key === "about" && c.issueForm && path[0] === "contact_links") add(pair.value, "prose");
      else if (key === "placeholder" && formAttributes && (control === "input" || control === "textarea")) add(pair.value, "label");
      else if (key === "value" && formAttributes && control === "markdown") add(pair.value, "prose");
      else if (key === "body" && ownString(node, "type") === "markdown") add(pair.value, "prose");
      else if (key === "options" && formAttributes && control === "dropdown" && isSeq(pair.value)) for (const option of pair.value.items) add(option, "label");
      walk(pair.value, [...path, key], control);
    }
  };
  const stepNames = (steps: unknown): void => {
    if (isSeq(steps)) for (const step of steps.items) add(ownNode(step, "name"), "label");
  };
  if (c.workflow) {
    const events = ownNode(root, "on");
    for (const event of ["workflow_dispatch", "workflow_call"] as const) {
      const declaration = ownNode(events, event);
      for (const kind of event === "workflow_call" ? ["inputs", "outputs"] : ["inputs"]) {
        const fields = ownNode(declaration, kind);
        if (isMap(fields)) for (const field of fields.items) add(ownNode(field.value, "description"), "prose");
      }
    }
    const jobs = ownNode(root, "jobs");
    if (isMap(jobs)) for (const job of jobs.items) stepNames(ownNode(job.value, "steps"));
  } else if (/(?:^|\/)citation\.cff$/u.test(c.path)) {
    if (isMap(root)) for (const pair of root.items) {
      const key = keyOf(pair.key);
      if (key === "title") add(pair.value, "label");
      else if (key === "abstract" || key === "message") add(pair.value, "prose");
    }
  } else if (schemaObject(root, c)) schema(root);
  else walk(root, []);
  if (c.action) {
    const runs = ownNode(root, "runs");
    if (ownString(runs, "using") === "composite") stepNames(ownNode(runs, "steps"));
  }
  return spans;
}

/**
 * Shared YAML/frontmatter owner. Offset is additive to the fragment's physical
 * lines. Scalars are decoded by the actual parser and mapped to physical
 * content lines before the shared Markdown collector. Aliases are not expanded.
 */
export function yamlWritingSpans(source: string, lineOffset = 0, path = "frontmatter.yaml"): readonly WritingSpan[] {
  if (!Number.isSafeInteger(lineOffset) || lineOffset < 0) throw new RangeError("Writing line offset must be a nonnegative integer");
  const lines = new LineCounter();
  const documents = parseAllDocuments(source, { keepSourceTokens: true, strict: true, lineCounter: lines });
  if (documents.some(document => document.errors.length > 0)) throw new SyntaxError("Writing metadata is not valid YAML");
  return documents.flatMap(document => collect(source, document.contents, context(path), lineOffset, lines));
}

/** Caller owns authored/generated/third-party file selection; this owner selects human fields within a supported file. */
export function dataWritingSpans(path: string, source: string): readonly WritingSpan[] {
  if (!DATA_EXTENSIONS.test(path) && !CITATION_PATH.test(path.replaceAll("\\", "/"))) return [];
  const c = context(path);
  if (/\.json$/iu.test(path)) {
    try { JSON.parse(source); } catch { throw new SyntaxError("Writing metadata is not valid JSON"); }
    // JSON permits duplicate keys; retain each authored occurrence and its range.
    const lines = new LineCounter();
    const documents = parseAllDocuments(source, { keepSourceTokens: true, strict: true, uniqueKeys: false, lineCounter: lines });
    if (documents.length !== 1 || documents[0]!.errors.length > 0) throw new SyntaxError("Writing metadata has no valid JSON source tree");
    return collect(source, documents[0]!.contents, c, 0, lines);
  }
  return yamlWritingSpans(source, 0, path);
}
