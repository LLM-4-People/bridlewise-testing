/**
 * THE ARCHITECTURE'S MODULE DECISIONS, AS TEXT: their one reader and their
 * one form.
 *
 * `src/architecture-modules.ts` holds what is AUTHORED about the modules, and
 * only that: one line per folder classification (realm, layer, owner every
 * module under it takes) and one line per module whose id, classification,
 * role, effects, ports, owned state or authority differs from what its path
 * and folder derive. Both lists are sorted. A module that is only what its
 * folder says has no line, so adding modules A and B in two branches changes
 * nothing here (#221), and two branches that decide about different modules
 * touch different lines.
 *
 * What the source itself says (its exports, its imports) is never written:
 * the architecture check derives it every time. The module list itself is the
 * tree's (`architectureManifestOf`).
 *
 * The module registrar (`harness sync`) writes the file: it removes the entry
 * of a deleted module, marks a detected entry point a composition root, and
 * writes both lists in the one form {@link architectureModulesText} renders
 * (a field equal to what is derived is dropped, an entry left with nothing is
 * dropped). It reads the TEXT here, never the module it rewrites; a guard
 * that needs the decisions reads them here too, without executing the module.
 */
import { parse as parseModule } from "@babel/parser";
import { z } from "zod";

import { ARCHITECTURE_MANIFEST, architectureDirectoryDefault, architectureModuleId, type ArchitectureDirectoryDefault, type ArchitectureModuleEntry } from "../architecture-manifest.ts";
import { InputError } from "../kernel/errors.ts";
import { astNode, astNodeArray, type AstNode } from "../quality-packs/prevention/ast-helpers.ts";

/** The authored module decisions, engine-relative. */
export const ARCHITECTURE_MODULES_PATH = "src/architecture-modules.ts";

const REALM = z.enum(["builder", "runtime", "shared", "safety"]);
const LAYER = z.enum(["trusted-kernel", "domain", "ports", "application", "infrastructure", "interface", "verification"]);
const NAMES = z.array(z.string().min(1));
const DIRECTORY_SCHEMA = z.strictObject({
  directory: z.string().regex(/^(?:[^/]+\/)+$/u),
  realm: REALM,
  layer: LAYER,
  owner: z.string().min(1),
});
/** Every authored field of a module, in the one order a line renders them. */
const ENTRY_SCHEMA = z.strictObject({
  path: z.string().min(1),
  id: z.string().min(1).optional(),
  realm: REALM.optional(),
  layer: LAYER.optional(),
  owner: z.string().min(1).optional(),
  executionBoundary: z.enum(["pure", "read-adapter", "effect-adapter", "interface", "composition-root", "verification"]).optional(),
  compositionRoot: z.boolean().optional(),
  ports: z.strictObject({ requires: NAMES, provides: NAMES }).optional(),
  effects: z.array(z.enum([
    "child-process", "cryptography", "environment-access", "filesystem-read", "filesystem-write", "git", "network",
    "process-control", "process-status",
  ])).optional(),
  configPaths: NAMES.optional(),
  stateOwners: NAMES.optional(),
  projectionOwners: NAMES.optional(),
  authorityFamilies: z.array(z.enum(["configuration", "data-classification", "errors", "events"])).optional(),
  authorityIdentifiers: NAMES.optional(),
  responsibilities: NAMES.optional(),
});
const FIELD_ORDER = Object.keys(ENTRY_SCHEMA.shape) as readonly (keyof ArchitectureModuleEntry)[];

/** The module decisions read from the file's text. */
export type ArchitectureModuleDecisions = Readonly<{
  defaults: readonly ArchitectureDirectoryDefault[];
  entries: readonly ArchitectureModuleEntry[];
}>;

/** Named source text, never imported or evaluated by the family reader. */
export type ArchitectureModuleDecisionText = Readonly<{ path: string; text: string }>;

/** The validated decisions and physical leaf census (empty leaves stay present). */
type ArchitectureModuleDecisionFamily = Readonly<{
  decisions: ArchitectureModuleDecisions;
  leafPaths: readonly string[];
}>;

const DECISION_DIRECTORY = `${ARCHITECTURE_MODULES_PATH.slice(0, ARCHITECTURE_MODULES_PATH.lastIndexOf("/"))}/architecture-module-decisions`;
const DEFAULTS_EXPORT = "ARCHITECTURE_DIRECTORY_DEFAULTS";
const ENTRIES_EXPORT = "ARCHITECTURE_MODULES";
const PATHS_EXPORT = "ARCHITECTURE_MODULE_DECISION_PATHS";

const HEADER = `/**
 * THE ARCHITECTURE'S MODULE DECISIONS: one line each, sorted.
 *
 * A folder line classifies every module under it (the deepest folder wins).
 * A module line records only what differs from what its path and folder
 * derive: an id, a realm, layer or owner, a composition-root role or
 * execution boundary, ports, effects, config paths, owned state and
 * projections, authority, responsibilities. A module that is only what its
 * folder says has no line. What a source says (exports, imports) is derived
 * by the architecture check and never written here.
 *
 * \`harness sync\` (the module registrar) removes the line of a deleted
 * module, marks a detected entry point a composition root, and writes this
 * file in its one form (src/workflow/architecture-module-entries.ts);
 * \`harness check\` refuses any other. Edit a line to change a decision.
 */
import type { ArchitectureDirectoryDefault, ArchitectureModuleEntry } from "./architecture-manifest.ts";

`;

function refused(message: string): InputError {
  return new InputError(`${ARCHITECTURE_MODULES_PATH}: ${message}`, "architecture_modules_invalid");
}

/** A literal's value: a string, a boolean, an array or an object of them. Anything else is refused. */
function literalValue(node: AstNode | undefined): unknown {
  switch (node?.type) {
    case "StringLiteral":
    case "BooleanLiteral":
      return node.value;
    case "ArrayExpression": {
      const elements = astNodeArray(node.elements);
      if (!Array.isArray(node.elements) || elements.length !== node.elements.length) throw refused("an array holds a hole, not a literal");
      return elements.map((element) => literalValue(element));
    }
    case "ObjectExpression": {
      const names = new Set<string>();
      return Object.fromEntries(astNodeArray(node.properties).map((property) => {
        const key = astNode(property.key);
        if (property.type !== "ObjectProperty" || property.computed === true || (key?.type !== "Identifier" && key?.type !== "StringLiteral")) {
          throw refused(`a property is not a plain key: ${String(property.type)}`);
        }
        const name = String(key.type === "Identifier" ? key.name : key.value);
        if (names.has(name)) throw refused(`two properties decide ${name}`);
        names.add(name);
        return [name, literalValue(astNode(property.value))];
      }));
    }
    default:
      throw refused(`a line holds a ${String(node?.type)}, not a literal`);
  }
}

function exportedArray(program: AstNode, name: string): readonly AstNode[] {
  const declarations = astNodeArray(program.body).flatMap((statement) =>
    statement.type === "ExportNamedDeclaration" && astNode(statement.declaration)?.type === "VariableDeclaration"
      ? astNodeArray(astNode(statement.declaration)!.declarations)
      : []);
  const array = astNode(declarations.find((declaration) => astNode(declaration.id)?.name === name)?.init);
  if (array?.type !== "ArrayExpression") throw refused(`no \`export const ${name} = [...]\` array`);
  const elements = astNodeArray(array.elements);
  if (!Array.isArray(array.elements) || elements.length !== array.elements.length) throw refused(`the ${name} array holds a hole`);
  return elements;
}

function checked<T>(schema: z.ZodType<T>, value: unknown, what: string): T {
  const result = schema.safeParse(value);
  if (!result.success) throw refused(`a line is not ${what}: ${result.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`).join("; ")}`);
  return result.data;
}

function parsed<T>(schema: z.ZodType<T>, node: AstNode, what: string): T {
  return checked(schema, literalValue(node), what);
}

/**
 * The decisions of `text` (the file's contents), in file order, each checked
 * against its fields: a line that is not a plain literal, misses a field or
 * carries an unknown one is refused (`architecture_modules_invalid`).
 */
export function readArchitectureModuleDecisions(text: string): ArchitectureModuleDecisions {
  const program = parseModule(text, { sourceType: "module", plugins: ["typescript"], errorRecovery: false }).program as unknown as AstNode;
  return decisionsFromProgram(program);
}

/** One literal-row extraction and raw-key check for legacy and already-parsed family leaves. */
function decisionsFromProgram(program: AstNode): ArchitectureModuleDecisions {
  const decisions = {
    defaults: exportedArray(program, DEFAULTS_EXPORT).map((node) => parsed(DIRECTORY_SCHEMA, node, "a folder classification") as ArchitectureDirectoryDefault),
    entries: exportedArray(program, ENTRIES_EXPORT).map((node) => parsed(ENTRY_SCHEMA, node, "a module decision") as ArchitectureModuleEntry),
  };
  validateDecisionKeys(decisions);
  return decisions;
}

/** Is `field` of `entry` exactly what the module takes without it (from its path, its folder or the contract's default)? */
function isDerived(entry: ArchitectureModuleEntry, field: keyof ArchitectureModuleEntry, defaults: readonly ArchitectureDirectoryDefault[]): boolean {
  const value = entry[field];
  if (value === undefined) return true;
  const folder = architectureDirectoryDefault(entry.path, defaults);
  switch (field) {
    case "path": return false;
    case "id": return value === architectureModuleId(entry.path);
    case "realm": case "layer": case "owner": return folder !== undefined && value === folder[field];
    case "executionBoundary": return value === "pure";
    case "compositionRoot": return value === false;
    case "ports": return entry.ports!.requires.length === 0 && entry.ports!.provides.length === 0;
    case "responsibilities": return entry.responsibilities!.length === 1 && entry.responsibilities![0] === (entry.id ?? architectureModuleId(entry.path));
    default: return Array.isArray(value) && value.length === 0;
  }
}

const byKey = <T,>(key: (item: T) => string) => (left: T, right: T): number => key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0;

/** Each item rendered `{ field: value, … }` on one line. */
const line = (fields: readonly (readonly [string, unknown])[]): string => `  { ${fields.map(([field, value]) => `${field}: ${JSON.stringify(value)}`).join(", ")} },`;

/**
 * THE ONE FORM of the decisions: the fixed header, the folder lines sorted by
 * folder, then the module lines sorted by path, each holding only what is not
 * derived (an entry left with nothing is dropped). Two lines for one folder or
 * one path are refused.
 */
function normalizedDecisions(decisions: ArchitectureModuleDecisions): ArchitectureModuleDecisions {
  validateDecisionKeys(decisions);
  const defaults = decisions.defaults.toSorted(byKey((entry) => entry.directory));
  const entries = decisions.entries
    .map((entry) => Object.fromEntries(FIELD_ORDER.filter((field) => !isDerived(entry, field, defaults)).map((field) => [field, entry[field]])) as ArchitectureModuleEntry)
    .filter((entry) => Object.keys(entry).length > 1)
    .toSorted(byKey((entry) => entry.path));
  return { defaults, entries };
}

const block = (name: string, type: string, lines: readonly string[]): string =>
  `export const ${name}: readonly ${type}[] = [\n${lines.map((text) => `${text}\n`).join("")}];\n`;
const defaultLine = (entry: ArchitectureDirectoryDefault): string => line([["directory", entry.directory], ["realm", entry.realm], ["layer", entry.layer], ["owner", entry.owner]]);
const entryLine = (entry: ArchitectureModuleEntry): string => line(FIELD_ORDER.filter((field) => entry[field] !== undefined).map((field) => [field, entry[field]] as const));

export function architectureModulesText(decisions: ArchitectureModuleDecisions): string {
  const { defaults, entries } = normalizedDecisions(decisions);
  return `${HEADER}${block(DEFAULTS_EXPORT, "ArchitectureDirectoryDefault", defaults.map(defaultLine))}\n` +
    block(ENTRIES_EXPORT, "ArchitectureModuleEntry", entries.map(entryLine));
}

/** A canonical POSIX engine-relative name; aliases are refused, never normalized. */
function canonicalPath(path: string, directory = false): void {
  if (typeof path !== "string" || path.length === 0 || path.startsWith("/") || path.includes("\\") || path.includes("\0") || path.endsWith("/") !== directory) {
    throw refused(`not a canonical ${directory ? "directory" : "path"}: ${String(path)}`);
  }
  const parts = (directory ? path.slice(0, -1) : path).split("/");
  if (parts.some((part) => part === "" || part === "." || part === "..")) throw refused(`not a canonical path: ${path}`);
}

function uniqueKeys(keys: readonly string[], what: string): void {
  const seen = new Set<string>();
  for (const key of keys) {
    if (seen.has(key)) throw refused(`two lines decide the ${what} ${key}`);
    seen.add(key);
  }
}

/** Raw keys are checked before any lookup or derived-only decision disappears. */
function validateDecisionKeys(decisions: ArchitectureModuleDecisions): void {
  for (const entry of decisions.defaults) canonicalPath(entry.directory, true);
  for (const entry of decisions.entries) canonicalPath(entry.path);
  uniqueKeys(decisions.defaults.map((entry) => entry.directory), "folder");
  uniqueKeys(decisions.entries.map((entry) => entry.path), "path");
}

/** The one bucket rule, shared by defaults, entries, imports, self paths and output ownership. */
function architectureModuleDecisionLeafPath(path: string): string | undefined {
  const directory = typeof path === "string" && path.endsWith("/");
  canonicalPath(path, directory);
  const root = ARCHITECTURE_MANIFEST.sourceRoots.find((prefix) => path.startsWith(prefix));
  if (root === undefined) return undefined;
  const parent = directory ? path.slice(0, -1) : path.slice(0, path.lastIndexOf("/"));
  const folder = parent.slice(root.length).split("/")[0];
  // Static ESM imports must not acquire URL delimiters, escapes or controls.
  // Such legacy logical buckets remain central; an attempted physical leaf refuses.
  if (!folder || folder.startsWith(".") || /[:?#\[\]@!$&'()*+,;=%\p{Cc}\p{Cs}]/u.test(folder)) return undefined;
  return `${DECISION_DIRECTORY}/${root}${folder}.ts`;
}

/** A leaf's bucket prefix, validated by round-tripping the one ownership rule. */
function leafPrefix(path: string): string {
  canonicalPath(path);
  const prefix = `${DECISION_DIRECTORY}/`;
  if (!path.startsWith(prefix) || !path.endsWith(".ts")) throw refused(`not a decision leaf: ${path}`);
  const bucket = `${path.slice(prefix.length, -3)}/`;
  if (architectureModuleDecisionLeafPath(bucket) !== path) throw refused(`not a canonical decision leaf: ${path}`);
  return bucket;
}

/** Loaded-image paths only: a missing own export is legacy, a present invalid export is refused. */
export function architectureModuleDecisionPaths(namespace: object): readonly string[] {
  if (namespace === null || typeof namespace !== "object") throw refused("a module namespace is required");
  const property = Object.getOwnPropertyDescriptor(namespace, PATHS_EXPORT);
  if (property === undefined) return [ARCHITECTURE_MODULES_PATH];
  if (!("value" in property) || !Array.isArray(property.value)) throw refused(`the ${PATHS_EXPORT} export is not an array`);
  const paths: string[] = [];
  for (let index = 0; index < property.value.length; index += 1) {
    const item = Object.getOwnPropertyDescriptor(property.value, String(index));
    if (item === undefined || !("value" in item) || typeof item.value !== "string") throw refused(`the ${PATHS_EXPORT} export holds a hole or nonliteral path`);
    canonicalPath(item.value);
    if (item.value !== ARCHITECTURE_MODULES_PATH) leafPrefix(item.value);
    paths.push(item.value);
  }
  uniqueKeys(paths, "decision file");
  if (!paths.includes(ARCHITECTURE_MODULES_PATH)) throw refused(`the ${PATHS_EXPORT} export omits its central file`);
  return paths;
}

/** Select family names from an existing source census; no filesystem or second domain catalogue. */
function familyFilePaths(sourcePaths: readonly string[]): readonly string[] {
  for (const path of sourcePaths) canonicalPath(path);
  const paths = sourcePaths.filter((path) => path === ARCHITECTURE_MODULES_PATH || path.startsWith(`${DECISION_DIRECTORY}/`));
  for (const path of paths) if (path !== ARCHITECTURE_MODULES_PATH) leafPrefix(path);
  uniqueKeys(paths, "decision file");
  if (!paths.includes(ARCHITECTURE_MODULES_PATH)) throw refused("the source census has no central decision file");
  return paths.toSorted();
}

/** The caller owns source reading; this owner owns the common canonical family selection. */
export function architectureModuleDecisionSources(
  sourcePaths: readonly string[],
  readText: (path: string) => string | null,
): readonly ArchitectureModuleDecisionText[] {
  return familyFilePaths(sourcePaths).map((path) => {
    const text = readText(path);
    if (typeof text !== "string") throw refused(`${path}: the decision source is unavailable`);
    return { path, text };
  });
}

type NamespaceImport = Readonly<{ name: string; path: string }>;
type FamilyFile = Readonly<{
  path: string;
  program: AstNode;
  namespaces: readonly NamespaceImport[];
  exports: ReadonlySet<string>;
}>;
type Part<T> = Readonly<{ value: T }> | Readonly<{ leaf: string }>;

function parseFamilyFile(source: ArchitectureModuleDecisionText, root: boolean): FamilyFile {
  let program: AstNode;
  try { program = parseModule(source.text, { sourceType: "module", plugins: ["typescript"], errorRecovery: false }).program as unknown as AstNode; }
  catch { throw refused(`${source.path}: invalid TypeScript source`); }
  if (astNodeArray(program.directives).length !== 0 || program.interpreter != null) throw refused(`${source.path}: directives and interpreters are not decision data`);
  const namespaces: NamespaceImport[] = [], exports = new Set<string>();
  let typeImports = 0;
  for (const statement of astNodeArray(program.body)) {
    if (statement.type === "ImportDeclaration") {
      if (astNodeArray(statement.attributes).length !== 0 || astNodeArray(statement.assertions).length !== 0 || statement.phase != null || statement.module === true || statement.importKind !== undefined && statement.importKind !== "type" && statement.importKind !== "value") throw refused(`${source.path}: import attributes and loading modifiers are not allowed`);
      const imported = astNode(statement.source), specifiers = astNodeArray(statement.specifiers);
      if (imported?.type !== "StringLiteral" || typeof imported.value !== "string") throw refused(`${source.path}: an import is not a literal path`);
      if (statement.importKind === "type") {
        const expected = root ? "./architecture-manifest.ts" : "../../architecture-manifest.ts";
        const names = specifiers.map((specifier) => String(astNode(specifier.imported)?.name));
        if (imported.value !== expected || specifiers.length !== 2 || !names.includes("ArchitectureDirectoryDefault") || !names.includes("ArchitectureModuleEntry") || specifiers.some((specifier) => specifier.type !== "ImportSpecifier" || astNode(specifier.local)?.name !== astNode(specifier.imported)?.name)) {
          throw refused(`${source.path}: not the canonical decision type import`);
        }
        typeImports += 1;
      } else {
        const specifier = specifiers[0];
        if (!root || specifiers.length !== 1 || specifier?.type !== "ImportNamespaceSpecifier" || !imported.value.startsWith("./")) throw refused(`${source.path}: only static namespace leaf imports are allowed`);
        const path = `${ARCHITECTURE_MODULES_PATH.slice(0, ARCHITECTURE_MODULES_PATH.lastIndexOf("/") + 1)}${imported.value.slice(2)}`;
        leafPrefix(path);
        namespaces.push({ name: String(astNode(specifier.local)?.name), path });
      }
      continue;
    }
    const declaration = astNode(statement.declaration), declarations = astNodeArray(declaration?.declarations), id = astNode(declarations[0]?.id);
    if (statement.type !== "ExportNamedDeclaration" || declaration?.type !== "VariableDeclaration" || declaration.kind !== "const" || declaration.declare === true || statement.exportKind === "type" || declarations.length !== 1 || id?.type !== "Identifier") throw refused(`${source.path}: only literal decision arrays are allowed`);
    const name = String(id.name);
    if (![DEFAULTS_EXPORT, ENTRIES_EXPORT, PATHS_EXPORT].includes(name) || exports.has(name)) throw refused(`${source.path}: unsupported or duplicate export ${name}`);
    exports.add(name);
    exportedArray(program, name);
  }
  if (typeImports > 1 || (!root && typeImports !== 1) || !exports.has(DEFAULTS_EXPORT) || !exports.has(ENTRIES_EXPORT) || (!root && !exports.has(PATHS_EXPORT))) throw refused(`${source.path}: missing canonical decision arrays or type import`);
  uniqueKeys(namespaces.map((entry) => entry.name), "namespace");
  uniqueKeys(namespaces.map((entry) => entry.path), "leaf import");
  return { path: source.path, program, namespaces, exports };
}

function partsOf<T>(file: FamilyFile, name: string, decode: (node: AstNode) => T): readonly Part<T>[] {
  const nodes = exportedArray(file.program, name), used = new Set<string>();
  const byNamespace = new Map(file.namespaces.map((entry) => [entry.name, entry]));
  const parts = nodes.map((node): Part<T> => {
    if (node.type !== "SpreadElement") return { value: decode(node) };
    const member = astNode(node.argument), object = astNode(member?.object), property = astNode(member?.property);
    const imported = object?.type === "Identifier" && typeof object.name === "string" ? byNamespace.get(object.name) : undefined;
    if (member?.type !== "MemberExpression" || member.computed === true || member.optional === true || property?.type !== "Identifier" || property.name !== name || imported === undefined || used.has(imported.path)) throw refused(`${file.path}: not a once-only static namespace spread of ${name}`);
    used.add(imported.path);
    return { leaf: imported.path };
  });
  if (used.size !== file.namespaces.length) throw refused(`${file.path}: ${name} omits a declared namespace`);
  return parts;
}

function stringLiteral(node: AstNode): string {
  const value = literalValue(node);
  if (typeof value !== "string") throw refused("a decision self path is not a literal string");
  canonicalPath(value);
  return value;
}

/** Pure family reader. An unimported physical leaf is pending only while it is canonical and empty. */
export function readArchitectureModuleDecisionFamily(texts: readonly ArchitectureModuleDecisionText[]): ArchitectureModuleDecisionFamily {
  if (!Array.isArray(texts)) throw refused("named decision texts must be an array");
  for (const source of texts) {
    if (source === null || typeof source !== "object" || typeof source.path !== "string" || typeof source.text !== "string") throw refused("each decision source needs a path and text");
    canonicalPath(source.path);
    if (source.path !== ARCHITECTURE_MODULES_PATH) leafPrefix(source.path);
  }
  const census = familyFilePaths(texts.map((source) => source.path));
  if (census.length !== texts.length) throw refused("named texts include a non-family source");
  const source = texts.find((item) => item.path === ARCHITECTURE_MODULES_PATH);
  if (source === undefined) throw refused("the family has no central file");
  const leafTexts = texts.filter((item) => item.path !== ARCHITECTURE_MODULES_PATH);
  // Family input always uses the closed static grammar, even with no leaf texts.
  // The standalone legacy reader remains available for its broader old fixtures.
  const root = parseFamilyFile(source, true);
  const leaves = leafTexts.map((item) => {
    const file = parseFamilyFile(item, false), decisions = decisionsFromProgram(file.program);
    const self = exportedArray(file.program, PATHS_EXPORT).map(stringLiteral);
    if (self.length !== 1 || self[0] !== item.path) throw refused(`${item.path}: the self-path export must name exactly this leaf`);
    return { file, decisions, self };
  });
  const byLeafPath = new Map(leaves.map((leaf) => [leaf.file.path, leaf]));
  const active = new Set(root.namespaces.map((entry) => entry.path));
  for (const imported of root.namespaces) if (!byLeafPath.has(imported.path)) throw refused(`missing declared leaf ${imported.path}`);
  const defaults = partsOf(root, DEFAULTS_EXPORT, (node) => parsed(DIRECTORY_SCHEMA, node, "a folder classification") as ArchitectureDirectoryDefault);
  const entries = partsOf(root, ENTRIES_EXPORT, (node) => parsed(ENTRY_SCHEMA, node, "a module decision") as ArchitectureModuleEntry);
  const rootDefaults = defaults.flatMap((part) => "value" in part ? [part.value] : []), rootEntries = entries.flatMap((part) => "value" in part ? [part.value] : []);
  validateDecisionKeys({ defaults: [...rootDefaults, ...leaves.flatMap((leaf) => leaf.decisions.defaults)], entries: [...rootEntries, ...leaves.flatMap((leaf) => leaf.decisions.entries)] });
  for (const leaf of leaves) {
    for (const row of leaf.decisions.defaults) if (architectureModuleDecisionLeafPath(row.directory) !== leaf.file.path) throw refused(`${leaf.file.path}: wrong-domain folder ${row.directory}`);
    for (const row of leaf.decisions.entries) if (architectureModuleDecisionLeafPath(row.path) !== leaf.file.path) throw refused(`${leaf.file.path}: wrong-domain path ${row.path}`);
    if (!active.has(leaf.file.path) && (leaf.decisions.defaults.length !== 0 || leaf.decisions.entries.length !== 0)) throw refused(`${leaf.file.path}: a pending leaf must be empty until registration activates its bucket`);
  }
  for (const row of rootDefaults) if (active.has(architectureModuleDecisionLeafPath(row.directory) ?? "")) throw refused(`the central file still decides active folder ${row.directory}`);
  for (const row of rootEntries) if (active.has(architectureModuleDecisionLeafPath(row.path) ?? "")) throw refused(`the central file still decides active path ${row.path}`);
  if (active.size !== 0 && !root.exports.has(PATHS_EXPORT)) throw refused(`the facade omits ${PATHS_EXPORT}`);
  if (root.exports.has(PATHS_EXPORT)) {
    const projection = partsOf(root, PATHS_EXPORT, (node) => {
      const path = stringLiteral(node);
      if (path !== ARCHITECTURE_MODULES_PATH) throw refused("the facade must derive leaf paths from namespace spreads");
      return path;
    }).flatMap((part) => "value" in part ? [part.value] : byLeafPath.get(part.leaf)!.self);
    const actual = architectureModuleDecisionPaths({ [PATHS_EXPORT]: projection }).toSorted();
    const expected = [ARCHITECTURE_MODULES_PATH, ...active].toSorted();
    if (actual.length !== expected.length || actual.some((path, index) => path !== expected[index])) throw refused("the facade path projection differs from its namespace census");
  }
  return {
    decisions: {
      defaults: defaults.flatMap((part) => "value" in part ? [part.value] : byLeafPath.get(part.leaf)!.decisions.defaults),
      entries: entries.flatMap((part) => "value" in part ? [part.value] : byLeafPath.get(part.leaf)!.decisions.entries),
    },
    leafPaths: leaves.map((leaf) => leaf.file.path).toSorted(),
  };
}

/** Stable and collision-free for each supported leaf bucket, including non-ASCII names. */
function namespaceFor(path: string): string {
  return `domain_${[...leafPrefix(path)].map((char) => /[A-Za-z0-9]/u.test(char) ? char : `_${char.codePointAt(0)!.toString(16)}_`).join("")}`;
}

function facadeLines<T>(rows: readonly T[], key: (row: T) => string, render: (row: T) => string, leaves: readonly string[], name: string): readonly string[] {
  return [
    ...rows.map((row) => ({ key: key(row), text: render(row) })),
    ...leaves.map((path) => ({ key: leafPrefix(path), text: `  ...${namespaceFor(path)}.${name},` })),
  ].toSorted(byKey((part) => part.key)).map((part) => part.text);
}

/** Normalize once with all global defaults, then render the complete canonical family write plan. */
export function architectureModuleDecisionFamilyTexts(family: ArchitectureModuleDecisionFamily): readonly ArchitectureModuleDecisionText[] {
  if (family == null || !Array.isArray(family.leafPaths) || !Array.isArray(family.decisions?.defaults) || !Array.isArray(family.decisions?.entries)) throw refused("a family needs decision arrays and a leaf-path census");
  for (const path of family.leafPaths) leafPrefix(path);
  uniqueKeys(family.leafPaths, "decision file");
  const decisions = {
    defaults: checked(z.array(DIRECTORY_SCHEMA), family.decisions.defaults, "folder classifications") as ArchitectureDirectoryDefault[],
    entries: checked(z.array(ENTRY_SCHEMA), family.decisions.entries, "module decisions") as ArchitectureModuleEntry[],
  };
  validateDecisionKeys(decisions);
  if (family.leafPaths.length === 0) return [{ path: ARCHITECTURE_MODULES_PATH, text: architectureModulesText(decisions) }];
  const leaves = family.leafPaths.toSorted(), leafSet = new Set(leaves), normalized = normalizedDecisions(decisions);
  const buckets = new Map<string, { defaults: ArchitectureDirectoryDefault[]; entries: ArchitectureModuleEntry[] }>();
  for (const path of [ARCHITECTURE_MODULES_PATH, ...leaves]) buckets.set(path, { defaults: [], entries: [] });
  const owner = (path: string): string => {
    const leaf = architectureModuleDecisionLeafPath(path);
    return leaf !== undefined && leafSet.has(leaf) ? leaf : ARCHITECTURE_MODULES_PATH;
  };
  // The globally normalized arrays are already canonical: partition each row
  // once and retain that order inside its owning file, including empty leaves.
  for (const entry of normalized.defaults) buckets.get(owner(entry.directory))!.defaults.push(entry);
  for (const entry of normalized.entries) buckets.get(owner(entry.path))!.entries.push(entry);
  const { defaults: centralDefaults, entries: centralEntries } = buckets.get(ARCHITECTURE_MODULES_PATH)!;
  const imports = leaves.map((path) => `import * as ${namespaceFor(path)} from ${JSON.stringify(`./${path.slice(ARCHITECTURE_MODULES_PATH.lastIndexOf("/") + 1)}`)};`).join("\n");
  const header = `${HEADER.trimEnd()}\n${imports}\n\n`;
  const projected = [
    { key: ARCHITECTURE_MODULES_PATH, text: `  ${JSON.stringify(ARCHITECTURE_MODULES_PATH)},` },
    ...leaves.map((path) => ({ key: path, text: `  ...${namespaceFor(path)}.${PATHS_EXPORT},` })),
  ].toSorted(byKey((part) => part.key)).map((part) => part.text);
  const central = `${header}${block(DEFAULTS_EXPORT, "ArchitectureDirectoryDefault", facadeLines(centralDefaults, (entry) => entry.directory, defaultLine, leaves, DEFAULTS_EXPORT))}\n` +
    `${block(ENTRIES_EXPORT, "ArchitectureModuleEntry", facadeLines(centralEntries, (entry) => entry.path, entryLine, leaves, ENTRIES_EXPORT))}\n${block(PATHS_EXPORT, "string", projected)}`;
  const leafHeader = HEADER.replace('from "./architecture-manifest.ts";', 'from "../../architecture-manifest.ts";');
  return [
    { path: ARCHITECTURE_MODULES_PATH, text: central },
    ...leaves.map((path) => {
      const bucket = buckets.get(path)!;
      return { path, text: `${leafHeader}${block(DEFAULTS_EXPORT, "ArchitectureDirectoryDefault", bucket.defaults.map(defaultLine))}\n` +
        `${block(ENTRIES_EXPORT, "ArchitectureModuleEntry", bucket.entries.map(entryLine))}\n${block(PATHS_EXPORT, "string", [`  ${JSON.stringify(path)},`])}` };
    }),
  ].toSorted(byKey((source) => source.path));
}
