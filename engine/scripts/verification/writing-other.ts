import { extractMarkdownWriting } from "../../../shared/markdown.ts";
import { isExternalWritingQuote, type WritingSpan } from "../../../shared/writing/policy.ts";
import { parseGitignoreLines } from "./gitignore-anchoring.ts";
import type { TreeSitterNode } from "../../src/intelligence/tree-sitter-backend.ts";

type Language = "python" | "bash" | "c" | "cpp";
type Passage = { firstRow: number; text: string };
// A substitution occupies a word position without exposing its contents.
const SUBSTITUTION = "\u0000";

function languageOf(path: string): Language | undefined {
  if (/\.py$/u.test(path)) return "python";
  if (/\.(?:sh|bash)$/u.test(path) || /^\.githooks\/(?:commit-msg|post-commit|pre-commit|pre-merge-commit|reference-transaction)$/u.test(path)) return "bash";
  if (/\.(?:c|h)$/u.test(path)) return "c";
  if (/\.(?:cc|cpp|cxx|hh|hpp|hxx)$/u.test(path)) return "cpp";
  return undefined;
}

function isGitignorePath(path: string): boolean {
  return path === ".gitignore" || path.endsWith("/.gitignore");
}

export function isOtherWritingPath(path: string): boolean {
  return isGitignorePath(path) || languageOf(path) !== undefined;
}

function comments(root: TreeSitterNode, source: string): Passage[] {
  const passages: Passage[] = [];
  const lines = source.split("\n");
  let previousRow = -2;
  let previousPrefix = "";
  for (const node of root.descendantsOfType(["comment"])) {
    const row = node.startPosition.row;
    const raw = node.text;
    if (/^#!|^#\s*(?:shellcheck\b|(?:-\*-\s*)?coding\s*[:=]|type:\s*ignore|noqa\b|pragma:)/u.test(raw)) continue;
    if (raw.startsWith("/*")) {
      const text = raw.replace(/^\/\*+\s?/u, match => match.includes("\n") ? "\n" : "").replace(/\*\/$/u, "")
        .split("\n").map(line => line.replace(/^[\t ]*\*[\t ]?/u, "")).join("\n");
      passages.push({ firstRow: row, text });
      previousRow = -2;
      continue;
    }
    const mark = raw.startsWith("//") ? "//" : "#";
    const indent = lines[row]?.match(/^[\t ]*/u)?.[0] ?? "";
    const standalone = (lines[row] ?? "").slice(indent.length).startsWith(mark);
    const prefix = indent + mark;
    const text = raw.slice(mark.length).replace(/^ ?/u, "");
    const previous = passages.at(-1);
    if (standalone && previous && previousRow + 1 === row && prefix === previousPrefix) previous.text += "\n" + text;
    else passages.push({ firstRow: row, text });
    previousRow = standalone ? row : -2;
    previousPrefix = prefix;
  }
  return passages;
}

function decodeEscape(raw: string): string {
  const code = /^\\(?:u([\da-fA-F]{4})|U([\da-fA-F]{8})|x([\da-fA-F]{2}))$/u.exec(raw);
  if (code) {
    const value = Number.parseInt(code[1] ?? code[2] ?? code[3]!, 16);
    if (value <= 0x10ffff) return String.fromCodePoint(value);
  }
  if (raw === "\\n" || raw === "\\t" || raw === "\\r") return " ";
  return raw === "\\\\" ? "\\" : raw;
}

/** Read only literal portions. Substitutions and format arguments are runtime data. */
function literal(node: TreeSitterNode | undefined, rawPython = false): Passage | undefined {
  if (!node || !["string", "string_literal", "raw_string"].includes(node.type)) return undefined;
  if (node.type === "raw_string") return {firstRow: node.startPosition.row, text: node.text.slice(1, -1)};
  const text = node.namedChildren.map(part => {
    if (part.type === "string_content") {
      if (rawPython || !part.namedChildren.length) return part.text;
      let cursor = 0;
      let text = "";
      for (const child of part.namedChildren) {
        const offset = child.startIndex - part.startIndex;
        text += part.text.slice(cursor, offset) + (child.type === "escape_sequence" ? decodeEscape(child.text) : SUBSTITUTION);
        cursor = child.endIndex - part.startIndex;
      }
      return text + part.text.slice(cursor);
    }
    if (part.type === "escape_sequence") return decodeEscape(part.text);
    if (part.type === "string_start" || part.type === "string_end") return "";
    return part.text.replace(/[^\n]+/gu, SUBSTITUTION);
  }).join("");
  return {firstRow: node.startPosition.row, text};
}

function pythonParts(root: TreeSitterNode): Passage[] {
  const found: Passage[] = [];
  const bodies = [root, ...root.descendantsOfType(["class_definition", "function_definition"])
    .map(node => node.childForFieldName("body")).filter((node): node is TreeSitterNode => node !== null)];
  for (const body of bodies) {
    const stmt = body.namedChildren.find(child => child.type !== "comment");
    const str = stmt?.type === "expression_statement" && stmt.namedChildren.length === 1 ? stmt.namedChildren[0] : undefined;
    if (!str || str.type !== "string" || !/^(?:r|u)?["']/iu.test(str.text)) continue;
    const doc = literal(str, /^[rR]/u.test(str.text));
    if (!doc) continue;
    const lines = doc.text.split("\n");
    const indents = lines.slice(1).filter(line => line.trim()).map(line => line.search(/\S/u));
    const indent = indents.length ? Math.min(...indents) : 0;
    let doctest = false;
    doc.text = lines.map((line, index) => {
      const prose = index === 0 ? line.trimStart() : line.slice(indent);
      if (!prose.trim()) doctest = false;
      if (/^\s*>>>/u.test(prose)) doctest = true;
      return doctest ? "" : prose;
    }).join("\n");
    found.push(doc);
  }
  for (const call of root.descendantsOfType(["call"])) {
    const callee = call.childForFieldName("function")?.text ?? "";
    const args = call.childForFieldName("arguments")?.namedChildren ?? [];
    const selected: TreeSitterNode[] = [];
    if (call.parent?.type === "raise_statement" && /^(?:[\w.]*Error|Exception|SystemExit)$/u.test(callee) && args[0]) selected.push(args[0]);
    if (callee === "argparse.ArgumentParser" || callee.endsWith(".add_argument")) {
      for (const arg of args) {
        const name = arg.childForFieldName("name")?.text;
        const value = arg.childForFieldName("value");
        if (arg.type === "keyword_argument" && value && (callee === "argparse.ArgumentParser" ? name === "description" || name === "epilog" : name === "help")) selected.push(value);
      }
    }
    for (const str of selected) {
      if (/^[rbf]*b[rbf]*["']/iu.test(str.text)) continue;
      const passage = literal(str, /^[rf]*r[rf]*["']/iu.test(str.text));
      if (passage) found.push(passage);
    }
  }
  return found;
}

function diagnostics(root: TreeSitterNode, language: Language): Passage[] {
  const found: Passage[] = [];
  if (language === "bash") {
    for (const statement of root.descendantsOfType(["redirected_statement"])) {
      const [command, redirect, extra] = statement.namedChildren;
      if (extra || command?.type !== "command" || redirect?.type !== "file_redirect" || !/^(?:1)?>&2$/u.test(redirect.text)) continue;
      const [name, message] = command.namedChildren;
      if (name?.type !== "command_name" || !["echo", "printf"].includes(name.text)) continue;
      const passage = literal(message);
      if (passage) found.push(passage);
    }
  } else {
    for (const call of root.descendantsOfType(["call_expression"])) {
      const callee = call.childForFieldName("function")?.text;
      const args = call.childForFieldName("arguments")?.namedChildren ?? [];
      const message = callee === "fprintf" && args[0]?.text === "stderr" ? args[1] : callee === "fputs" && args[1]?.text === "stderr" ? args[0] : undefined;
      const passage = literal(message);
      if (passage) found.push(passage);
    }
  }
  return found;
}

/** Retain blank Markdown lines while every real pattern ends the comment passage. */
function gitignorePassages(path: string, source: string): Passage[] {
  const passages: Passage[] = [];
  let current: Passage | undefined;
  for (const line of parseGitignoreLines(source, path)) {
    if (line.kind === "pattern") { current = undefined; continue; }
    if (line.kind === "blank") {
      if (current) current.text += "\n";
      continue;
    }
    if (current) current.text += "\n" + line.text;
    else {
      current = { firstRow: line.line - 1, text: line.text };
      passages.push(current);
    }
  }
  return passages;
}

function writingPassages(passages: readonly Passage[]): readonly WritingSpan[] {
  return passages.flatMap((part, index) => extractMarkdownWriting(part.text).flatMap((span, row) => {
    const line = part.firstRow + span.line;
    const unit = "passage:" + index + ":" + (span.unit ?? row);
    const located = { ...span, line, unit, decoded: true as const };
    if (span.opaque || span.kind === "file-description") return [located];
    const opaqueText = /\u0000|"[^"\n]*"|“[^”\n]*”|‘[^’\n]*’|(?<![\p{L}\p{N}])'[^'\n]*'(?![\p{L}\p{N}])/gu;
    const parts: WritingSpan[] = [];
    let start = 0;
    let previousQuoteEnd = 0;
    for (const hidden of span.text.matchAll(opaqueText)) {
      const attributed = hidden[0] === SUBSTITUTION || isExternalWritingQuote(span.text.slice(previousQuoteEnd, hidden.index));
      previousQuoteEnd = hidden.index + hidden[0].length;
      if (!attributed) continue;
      if (hidden.index > start) parts.push({ ...located, text: span.text.slice(start, hidden.index) });
      parts.push({ ...located, text: "", opaque: true });
      start = hidden.index + hidden[0].length;
    }
    if (start < span.text.length) parts.push({ ...located, text: span.text.slice(start) });
    return parts;
  })).sort((a, b) => a.line - b.line);
}

/** Only parser-selected comments, docstrings and authored diagnostic/help arguments. */
export async function otherWritingSpans(path: string, source: string): Promise<readonly WritingSpan[]> {
  if (isGitignorePath(path)) return writingPassages(gitignorePassages(path, source));
  const language = languageOf(path);
  if (!language) return [];
  const {initTreeSitterBackend, isLanguageReady, parseSync} = await import("../../src/intelligence/tree-sitter-backend.ts");
  await initTreeSitterBackend([language]);
  if (!isLanguageReady(language)) throw new SyntaxError("Writing grammar unavailable");
  const tree = parseSync(language, source);
  try {
    if (tree.root.hasError) throw new SyntaxError("Writing source could not be parsed");
    const passages = [...comments(tree.root, source), ...(language === "python" ? pythonParts(tree.root) : diagnostics(tree.root, language))];
    return writingPassages(passages);
  } finally {
    tree.done();
  }
}
