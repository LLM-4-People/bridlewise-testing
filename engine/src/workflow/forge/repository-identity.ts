/**
 * THE REPOSITORY IDENTITY: the one place every reference to this
 * repository's GitHub address is derived from. That covers its
 * `owner/name`, its web, clone and issue URLs, its project Pages address
 * and base path, and the names of the organisation's other Bridlewise
 * repositories. The source is the `forge` section: the organisation, the
 * web origin, and the repository of kind `trunk`.
 *
 * Renaming the repository (runbook P1.10)
 * is then one value in `bridlewise.config.json`, landed together with the
 * GitHub-side rename. Code reads it here, and generated files are
 * regenerated from it.
 */

import { extractMarkdown } from "../../../../shared/markdown.ts";
import { REPOSITORY_IDENTITY_BLOCKS } from "./repository-identity-protocol.ts";
import { workingTreeReader } from "../../git/tree-reader.ts";
import { deepFreeze } from "../../kernel/integrity.ts";
import { ForgeError } from "./codes.ts";
import { jsonText } from "./forge-state.ts";
import { configuredForge } from "./configured-forge.ts";
import { PRODUCT_NAME } from "../../kernel/product-identity.ts";
import { FORGE_CONFIG_SCHEMA, trunkRepository, type ForgeSettings } from "./forge-config.ts";
import { repositoryReferenceUrl } from "./repository-reference.ts";

/** One repository of the organisation, by its addresses. */
export type OrganisationRepository = Readonly<{
  name: string;
  /** `owner/name`. */
  fullName: string;
  /** Its web URL. */
  webUrl: string;
  /** Its Pages site: its own `site.host`'s root, or its project site on `pagesDomain`. */
  pagesUrl: string;
  /** The site's base path: `""` at its own host's root, `/name` on `pagesDomain`. */
  pagesBasePath: string;
  /** Its documentation: `site.docsPath` under its own host, else the site itself. */
  docsUrl: string;
}>;

export type RepositoryIdentity = Readonly<{
  /** The organisation (`LLM-4-People`). */
  owner: string;
  /** The repository's name (the trunk's, in the forge section). */
  name: string;
  /** `owner/name`, as the API and `actions/checkout` name it. */
  fullName: string;
  /** `https://github.com/owner/name`. */
  webUrl: string;
  /** The clone URL (`…/name.git`). */
  gitUrl: string;
  /** The issue tracker (`…/name/issues`). */
  issuesUrl: string;
  /** The site's base path: `""` on its own host (`site`), `/name` on `pagesDomain`. */
  pagesBasePath: string;
  /** The site: `<scheme>://<site.host>/` when the trunk declares its own host, else `<scheme>://<owner>.<pagesDomain>/name/`. */
  pagesUrl: string;
  /** The documentation: `site.docsPath` under the site's own host, else the site itself. */
  docsUrl: string;
  /** Every repository of the organisation the forge declares (this one included), by name. */
  organisationRepositories: readonly string[];
  /** Where the product is published (the repository declared `product: true`; the trunk itself after the P1.10 rename). */
  product: OrganisationRepository;
  /** The public preview repository (declared `preview: true`), if any: the product as published before the rename. */
  preview: OrganisationRepository | undefined;
  /** The sole private notes repository's protected branch root, if the topology declares that authority unambiguously. */
  notesEntryUrl: string | undefined;
}>;

/** The trunk repository's identity under `settings`. */
export function repositoryIdentity(settings: ForgeSettings): RepositoryIdentity {
  const owner = settings.organization;
  const { name } = trunkRepository(settings);
  const trunk = organisationRepository(settings, name);
  const webUrl = trunk.webUrl;
  const declared = (flag: "product" | "preview") => settings.repositories.find((repository) => repository[flag] === true);
  const notes = settings.repositories.filter((repository) => repository.kind === "notes");
  const notesRepository = notes.length === 1 ? notes[0] : undefined;
  const notesEntryUrl = notesRepository?.visibility === "private" && notesRepository.protectedBranch !== undefined
    ? `${organisationRepository(settings, notesRepository.name).webUrl}/tree/${encodeURIComponent(notesRepository.protectedBranch)}`
    : undefined;
  return deepFreeze({
    owner,
    name,
    fullName: `${owner}/${name}`,
    webUrl,
    gitUrl: `${webUrl}.git`,
    issuesUrl: `${webUrl}/issues`,
    pagesBasePath: trunk.pagesBasePath,
    pagesUrl: trunk.pagesUrl,
    docsUrl: trunk.docsUrl,
    organisationRepositories: settings.repositories.map((repository) => repository.name),
    product: organisationRepository(settings, declared("product")!.name),
    preview: declared("preview") === undefined ? undefined : organisationRepository(settings, declared("preview")!.name),
    notesEntryUrl,
  });
}

/** The addresses of the organisation's repository `name` under `settings`. */
function organisationRepository(settings: ForgeSettings, name: string): OrganisationRepository {
  const web = new URL(settings.webUrl);
  const owner = settings.organization;
  const site = settings.repositories.find((repository) => repository.name === name)?.site;
  // The site: the repository's own host at its root, or the project site on `<owner>.<pagesDomain>` (the owner lower-cased,
  // as the forge serves it); either way on the web origin's scheme.
  const pages = new URL(web.origin);
  pages.hostname = site === undefined ? `${owner.toLowerCase()}.${settings.pagesDomain}` : site.host;
  pages.pathname = site === undefined ? `/${name}/` : "/";
  const docs = new URL(site === undefined ? pages.pathname : site.docsPath, pages);
  return Object.freeze({
    name, fullName: `${owner}/${name}`, webUrl: `${web.origin}/${owner}/${name}`,
    pagesUrl: pages.href, pagesBasePath: site === undefined ? `/${name}` : "", docsUrl: docs.href,
  });
}

/**
 * THE P1.10 RENAME as the forge section's one edit (runbook P1.10; U-3), in
 * the order GitHub must see it, so no two repositories ever share a name:
 * 1. the preview repository (`preview: true`, today the product's) becomes
 *    `<name>-preview`, keeping its releases and its `preview` flag;
 * 2. the trunk takes the product's name ({@link PRODUCT_NAME}) and becomes
 *    the product's repository (`product: true` moves to it).
 * Every field that names a repository by name follows (the App page's legacy
 * Apps, the retired rulesets). The result is validated by the forge schema.
 * IDEMPOTENT: a section already renamed (the trunk carries the product's
 * name and the product flag) is answered unchanged, so the identity guard
 * that applies this edit to the configured section stays green once the
 * P1.10 PR has landed.
 */
export function productRenamedSettings(settings: ForgeSettings): ForgeSettings {
  const trunk = trunkRepository(settings);
  if (trunk.name === PRODUCT_NAME && trunk.product === true) return settings;
  const preview = settings.repositories.find((repository) => repository.preview === true);
  if (preview === undefined) throw new ForgeError("forge_declaration_invalid", "The rename needs the preview repository declared (preview: true).", { field: "repositories" });
  const renamed = new Map([[preview.name, `${preview.name}-preview`], [trunk.name, PRODUCT_NAME]]);
  const name = (current: string): string => renamed.get(current) ?? current;
  return FORGE_CONFIG_SCHEMA.parse({
    ...settings,
    repositories: settings.repositories.map((repository) => {
      const { product: _product, ...rest } = repository;
      return { ...rest, name: name(repository.name), ...(repository.kind === "trunk" ? { product: true as const } : {}) };
    }),
    appsPage: { ...settings.appsPage, legacyApps: settings.appsPage.legacyApps.map((app) => ({ ...app, repositories: app.repositories.map(name) })) },
    retired: settings.retired.map((entry) => ({ ...entry, repository: name(entry.repository) })),
  });
}

/** This checkout's repository identity, from its configured `forge` section (`forge_not_configured` without one). */
export function configuredRepositoryIdentity(): RepositoryIdentity {
  return repositoryIdentity(configuredForge());
}

/**
 * A Markdown reference to an identity link: `[text][repo:<path>]` (this
 * repository on GitHub), `[text][site:<path>]` (its Pages site),
 * `[text][docs:<path>]` (its documentation), `[text][product:<path>]` (the
 * product's repository), `[text][preview:<path>]` (the preview repository,
 * with its releases), `[text][preview-site:<path>]` (its Pages site),
 * and `[text][notes:]` (the private notes repository's
 * protected branch root). There is no product-site label: after P1.10 the
 * product repository is the trunk, and its site is `site:`/`docs:`.
 */
const IDENTITY_LABEL = /\]\[((?:repo|site|docs|product|preview|preview-site|notes):[^\]\s<>`]*)\]/gu;

/**
 * Identity references through the one Markdown grammar. Temporary inline
 * destinations expose uses before their definitions exist; the original
 * text and its link targets cannot collide with a marker, and no marker is
 * ever written to the document. Code and escapes follow the renderer.
 */
function identityLabelsOf(text: string): readonly string[] {
  if (text.search(IDENTITY_LABEL) === -1) return [];
  const originalLinks = extractMarkdown(text).links;
  // A collector target without a bare-URL autolink form: escaped link text must stay text.
  let prefix = "identity-label-marker:";
  while (text.includes(prefix) || originalLinks.some(({ target }) => target.startsWith(prefix))) prefix += "_/";
  const labels = new Map<string, string>();
  const projected = text.replace(IDENTITY_LABEL, (_match: string, label: string) => {
    const target = `${prefix}${String(labels.size)}`;
    labels.set(target, label);
    return `](${target})`;
  });
  return [...new Set(extractMarkdown(projected).links.flatMap(({ target }) => {
    const label = labels.get(target);
    return label === undefined ? [] : [label];
  }))].sort();
}

/** `text` with every block between `begin` and `end` holding `content` (a block without its end marker is refused). */
function withBlockContent(text: string, begin: string, end: string, content: string, field: string): string {
  let body = text;
  for (let at = body.indexOf(begin); at !== -1; at = body.indexOf(begin, at + 1)) {
    const close = body.indexOf(end, at);
    if (close === -1) throw new ForgeError("forge_identity_copy_invalid", `A ${field} block has no end marker.`, { field });
    body = `${body.slice(0, at + begin.length)}\n${content}\n${body.slice(close)}`;
  }
  return body;
}

/** The address an identity label names (see {@link IDENTITY_LABEL}); a `preview:` label with no preview declared is refused. */
function identityLinkTarget(label: string, identity: RepositoryIdentity): string {
  const [kind, ...rest] = label.split(":");
  const path = rest.join(":");
  const under = (base: string): string => (path === "" ? base : `${base}/${path}`);
  switch (kind) {
    case "site": return `${identity.pagesUrl}${path}`;
    case "product": return under(identity.product.webUrl);
    case "docs": return `${identity.docsUrl}${path}`;
    case "preview-site":
    case "preview":
      if (identity.preview === undefined) throw new ForgeError("forge_identity_copy_invalid", `The label [${label}] names the preview repository, and the forge section declares none (preview: true).`, { field: "preview" });
      return kind === "preview-site" ? `${identity.preview.pagesUrl}${path}` : under(identity.preview.webUrl);
    case "notes":
      if (path !== "" || identity.notesEntryUrl === undefined) throw new ForgeError("forge_identity_copy_invalid", `The label [${label}] requires exactly one private notes repository with a protectedBranch and names only its branch root.`, { field: "notes" });
      return identity.notesEntryUrl;
    default: return repositoryReferenceUrl(label, identity.webUrl)!;
  }
}

/**
 * A hand-written Markdown document with its identity links generated. The
 * prose names an address only by a reference label (`[text][repo:issues/57]`,
 * `[text][site:floor/help/]`). One block at the end defines exactly the
 * labels the text uses; a clone block holds the clone command, a heading
 * block the repository's name as a heading, and a variable block the
 * repository's `owner/name` as `REPO=` for commands in code. All are written from the
 * identity. A document that uses no label carries no block.
 */
export function withIdentityLinks(text: string, identity: RepositoryIdentity): string {
  let body = text;
  const begin = body.indexOf(REPOSITORY_IDENTITY_BLOCKS.links.begin);
  if (begin !== -1) {
    const end = body.indexOf(REPOSITORY_IDENTITY_BLOCKS.links.end, begin);
    if (end === -1) throw new ForgeError("forge_identity_copy_invalid", "A repository-links block has no end marker.", { field: "repository links" });
    body = `${body.slice(0, begin).replace(/\n+$/u, "\n")}${body.slice(end + REPOSITORY_IDENTITY_BLOCKS.links.end.length).replace(/^\n+/u, "")}`;
  }
  body = withBlockContent(body, REPOSITORY_IDENTITY_BLOCKS.clone.begin, REPOSITORY_IDENTITY_BLOCKS.clone.end, ["```bash", `git clone ${identity.gitUrl}`, `cd ${identity.name}`, "```"].join("\n"), "clone command");
  body = withBlockContent(body, REPOSITORY_IDENTITY_BLOCKS.heading.begin, REPOSITORY_IDENTITY_BLOCKS.heading.end, `# ${identity.name}`, "repository name heading");
  // Commands in code (where no reference label reaches) name the repository through this variable: `--repo "$REPO"`.
  body = withBlockContent(body, REPOSITORY_IDENTITY_BLOCKS.variable.begin, REPOSITORY_IDENTITY_BLOCKS.variable.end, ["```bash", `REPO=${identity.fullName}`, "```"].join("\n"), "repository variable");
  const labels = identityLabelsOf(body);
  if (labels.length === 0) return body;
  const definitions = labels.map((label) => `[${label}]: ${identityLinkTarget(label, identity)}`);
  return `${body.replace(/\n*$/u, "\n")}\n${REPOSITORY_IDENTITY_BLOCKS.links.begin}\n${definitions.join("\n")}\n${REPOSITORY_IDENTITY_BLOCKS.links.end}\n`;
}

/**
 * THE COPIES of the identity that other formats insist on carrying as text,
 * each GENERATED from it (a field, never the whole file):
 * - `package.json`: `repository.url`, `homepage`, `bugs.url`;
 * - `CITATION.cff`: `repository-code`;
 * - every owned Markdown document's identity links and clone command
 *   ({@link withIdentityLinks}).
 * Each answer is the file's full new text, for the forge-files arm of
 * `harness sync` to compare and write. A file the tree does not hold carries
 * no copy; a file that holds the copy in another shape is refused
 * (`forge_identity_copy_invalid`), never guessed.
 */
export function repositoryIdentityCopies(top: string, identity: RepositoryIdentity): ReadonlyMap<string, string> {
  const copies = new Map<string, string>();
  // One reader for every copy: the files the working tree owns.
  const tree = workingTreeReader(top);
  const manifestText = tree.text("package.json");
  if (manifestText !== null) {
    const manifest = JSON.parse(manifestText) as Record<string, unknown>;
    const record = (field: string): Record<string, unknown> => {
      const value = manifest[field];
      if (typeof value !== "object" || value === null || Array.isArray(value)) throw new ForgeError("forge_identity_copy_invalid", `package.json \`${field}\` is not an object with a url.`, { path: "package.json", field });
      return value as Record<string, unknown>;
    };
    const updated = { ...manifest, repository: { ...record("repository"), url: identity.gitUrl }, homepage: identity.webUrl, bugs: { ...record("bugs"), url: identity.issuesUrl } };
    // Key order is kept: the spread keeps each field where the file has it.
    copies.set("package.json", jsonText(updated));
  }
  const citation = tree.text("CITATION.cff");
  if (citation !== null) {
    const lines = citation.split("\n");
    const at = lines.flatMap((line, index) => (line.startsWith("repository-code:") ? [index] : []));
    if (at.length !== 1) throw new ForgeError("forge_identity_copy_invalid", `CITATION.cff must hold exactly one top-level repository-code line; it holds ${String(at.length)}.`, { path: "CITATION.cff", field: "repository-code" });
    lines[at[0]!] = `repository-code: "${identity.webUrl}"`;
    copies.set("CITATION.cff", lines.join("\n"));
  }
  const documents = tree.paths().filter((path) => path.endsWith(".md"));
  tree.prefetch(documents);
  for (const path of documents) {
    const text = tree.text(path);
    if (text === null) continue;
    const linked = withIdentityLinks(text, identity);
    if (linked !== text) copies.set(path, linked);
  }
  return copies;
}
