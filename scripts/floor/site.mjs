/**
 * THE ONE SITE BUILDER — the Pages site of the one repository, from one source.
 *
 * Three steps, each a pure function of its inputs:
 *
 * 1. `buildSiteSource` — the Jekyll source: this tree's `docs/` copied, its
 *    pages' relative links rewritten by the publish plan
 *    (`site-pages.mjs`), a front matter given to every plain Markdown page
 *    (its body wrapped as raw text: a GitHub Markdown page holds no Liquid),
 *    the redirect pages for older URLs, the `/v/` versions page and
 *    `versions.json` listing the released docs snapshots, and the deployment
 *    base path written into `_config.yml`, and the design system's generated
 *    assets (`site-design.mjs`).
 * 2. Jekyll (`actions/jekyll-build-pages`) turns that source into `_site`.
 * 3. `finishSite` — each release's PRE-BUILT docs snapshot (built at release
 *    time with the base path `<base>/v/<version>`, an immutable release
 *    asset) merged at `_site/v/<version>/`, then the whole output judged: the
 *    internal link crawl over every page (snapshots included) and the design
 *    coverage over the pages this build rendered.
 *
 * `buildRedirectSite` writes the organisation site's tree that answers the
 * old site (`LEGACY_SITE_URL`, from the repository identity) once the repository is renamed (Pages
 * URLs do not follow a rename): every old URL lands, in one hop, where the
 * plan's landing map (`landingPath`) sends it under the current site.
 *
 * Nothing here reads another repository or a network: the inputs are this
 * tree and the snapshot folder the workflow downloaded and verified.
 */
import { cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { identityOverlapIndex, resolveLocation } from "../../engine/src/filesystem/path-identity.ts";
import { join, resolve } from "node:path";

import { isMap, isScalar, parseDocument } from "yaml";

import { escapeHtml } from "../../shared/markup.ts";
import { buildAtlas } from "./atlas.mjs";
import { siteCoverage } from "./design-coverage.mjs";
import { relativePosix, stableJson } from "./files.mjs";
import { COORDINATES, LEGACY_SITE_URL, SITE_URL } from "./repository.mjs";
import { crawlSiteLinks } from "./site-links.mjs";
import { writeSiteDesign } from "./site-design.mjs";
import { builtPolicyViolations, judgeSiteStyles } from "./site-style.mjs";
import { BUILDER_OWNED_CONFIG_KEYS, DOCS_ROOT, RELEASE_VERSION as VERSION, SITE_SOURCE_ROOT, VERSIONS_FOLDER, landingMap, landingPath, legacyAliases, readVersions, rewritePageLinks, servedStatic, siteLinkTargets, siteSourceViolations, sitePlan, siteUrlForPermalink } from "./site-pages.mjs";
import { buildStatus } from "./status.mjs";

/**
 * Site paths Jekyll writes itself, so the source holds no file for them: each
 * with the plugin or rule that writes it.
 */
const JEKYLL_WRITES = Object.freeze(new Map([["/sitemap.xml", "jekyll-sitemap (docs/_config.yml plugins)"]]));

/**
 * The one markup owner, served to the browser pages that render markup
 * (for published pages that import it): generated at build time from
 * `shared/markup.ts` with its types stripped, so the page runs the same code
 * and the tree holds no second copy.
 */
export const BROWSER_MARKUP_MODULE = "assets/js/markup.js";
const MARKUP_OWNER = "shared/markup.ts";

export { VERSIONS_FOLDER, readVersions };
/** The file beside each moved page that forwards the reader to its new place. */
export const MOVED_SCRIPT = "moved.js";

function requireNewOutput(root, out) {
  const target = resolveLocation(resolve(out), "site output");
  if (lstatSync(target, { throwIfNoEntry: false }) !== undefined) fail(`site output must be a new directory; existing work is preserved: ${target}`);
  const source = resolveLocation(resolve(root, DOCS_ROOT), "documentation input");
  if (identityOverlapIndex().atOrUnder(target, source)) fail(`site output must stay outside its documentation input: ${target}`);
  return target;
}

function fail(message) {
  throw new Error(message);
}

/**
 * The site configuration READ AS YAML (the repository's one YAML reader): its
 * document and top-level keys, or the reasons it cannot be read. A repeated
 * key is a reason, never "the last one wins".
 */
export function readSiteConfig(text) {
  const document = parseDocument(text, { uniqueKeys: true, prettyErrors: false });
  const errors = [...document.errors, ...document.warnings].map((error) => error.message.split("\n")[0]);
  if (errors.length === 0 && !isMap(document.contents)) errors.push("the document is not a mapping");
  return { document, errors, keys: errors.length > 0 ? [] : document.contents.items.map((pair) => (isScalar(pair.key) ? String(pair.key.value) : String(pair.key))) };
}

/**
 * `text` (a site configuration) with `values` set, through the one YAML
 * reader. Only the keys the builder owns, and only where the source declares
 * none of them: it never adds a plugin, a gem or a theme behind the tracked
 * configuration's back, and no value has two owners.
 */
function configWith(text, values) {
  const foreign = Object.keys(values).filter((key) => !BUILDER_OWNED_CONFIG_KEYS.includes(key));
  if (foreign.length > 0) fail(`the builder owns only ${BUILDER_OWNED_CONFIG_KEYS.join(", ")}; it cannot set ${foreign.join(", ")}`);
  const { document, errors, keys } = readSiteConfig(text);
  if (errors.length > 0) fail(`${DOCS_ROOT}/_config.yml is unreadable: ${errors.join("; ")}`);
  const declared = keys.filter((key) => BUILDER_OWNED_CONFIG_KEYS.includes(key));
  if (declared.length > 0) fail(`${DOCS_ROOT}/_config.yml declares ${declared.join(", ")}, which the builder writes from the repository identity and the deployment`);
  for (const [key, value] of Object.entries(values)) document.set(key, value);
  return String(document);
}

function frontMatter(fields) {
  return `---\n${Object.entries(fields).map(([key, value]) => `${key}: ${JSON.stringify(value)}`).join("\n")}\n---\n\n`;
}

/** The accessible moved-page shell, shared by older paths and versioned live-artifact links. */
function writeMovedPage(directory, target, name) {
  writeFileSync(
      join(directory, "index.html"),
      frontMatter({ layout: "default", page_class: "article", title: `Moved: ${name}` })
        + `<div class="callout-warning" role="status">\n  <p>This page moved to <a href="${escapeHtml(target)}">${escapeHtml(target)}</a>.</p>\n</div>\n`
        // The forward is a file beside the page, not an inline script: the
        // page's Content-Security-Policies run only files under the site's path.
        + `<script src="${MOVED_SCRIPT}"></script>\n`,
    );
    writeFileSync(join(directory, MOVED_SCRIPT), `location.replace(${JSON.stringify(target)} + location.search + location.hash);\n`);
}

function versionsPage(versions, baseurl) {
  const rows = versions.map((version, index) => `| [${version}](${siteUrlForPermalink(`/${VERSIONS_FOLDER}/${version}/`, baseurl)}) | ${index === 0 ? "Latest release" : "Earlier release"} |`);
  return frontMatter({ layout: "default", page_class: "article", title: "Documentation versions", permalink: `/${VERSIONS_FOLDER}/` })
    + "# Documentation versions\n\n"
    + `The [current documentation](${siteUrlForPermalink("/", baseurl)}) follows \`main\`. Each release keeps the documentation it shipped with, built once from its release tag and published as an attested release asset; a snapshot never changes after its release.\n\n`
    + (versions.length === 0
      ? "No release has been published yet.\n"
      : `| Version | Status |\n|---|---|\n${rows.join("\n")}\n`);
}

/**
 * Step 1 (see the header): the Jekyll source at `out` from the tree at
 * `root`, for the deployment base path `baseurl`, listing the snapshots of
 * `versionsDir` (or none).
 */
/**
 * The floor data a build writes: the atlas of the tree and its status, read
 * offline (a snapshot's status is its history; the Pages workflow refreshes
 * the live one online afterwards).
 */
export async function floorDataOf(root) {
  const atlas = buildAtlas({ root });
  return { atlas, status: await buildStatus({ root, offline: true, counts: atlas.counts }) };
}

export async function buildSiteSource({ root, out, baseurl, versionsDir = null, release = null, floorData = floorDataOf, coordinates = COORDINATES }) {
  const repositoryRoot = resolve(root);
  const outRoot = resolve(out);
  const docs = join(repositoryRoot, DOCS_ROOT);
  if (!existsSync(join(docs, "_config.yml"))) fail(`${DOCS_ROOT}/_config.yml is missing: the tree at ${repositoryRoot} holds no site`);
  if (existsSync(join(docs, VERSIONS_FOLDER))) fail(`${DOCS_ROOT}/${VERSIONS_FOLDER}/ exists: that folder is the released snapshots' place on the site`);
  const violations = siteSourceViolations({ root: repositoryRoot, coordinates });
  if (violations.length > 0) fail(`the site source refuses (${String(violations.length)}):\n  ${violations.join("\n  ")}`);
  const plan = sitePlan({ root: repositoryRoot, coordinates, snapshot: release !== null });
  // A release snapshot is built once, at release time, for its own place on
  // the site (`<base>/v/<version>`); it carries no versions list of its own
  // and links the live one.
  if (release !== null) {
    if (!VERSION.test(release)) fail(`--release ${release} is not a version (<major>.<minor>.<patch>[-pre], the tag without its v)`);
    if (versionsDir !== null) fail("a release snapshot lists no versions: --release and --versions do not go together");
    if (!baseurl.endsWith(`/${VERSIONS_FOLDER}/${release}`)) fail(`a release snapshot is served at <base>/${VERSIONS_FOLDER}/${release}, not at ${baseurl}`);
  }
  const siteBase = release === null ? baseurl : baseurl.slice(0, -`/${VERSIONS_FOLDER}/${release}`.length);
  const versions = readVersions(versionsDir);

  rmSync(outRoot, { recursive: true, force: true });
  cpSync(docs, outRoot, { recursive: true, filter: (from) => !["_site", ".jekyll-cache"].includes(from.split(/[\\/]/u).pop()) });

  const errors = [];
  let rewrittenLinks = 0;
  let frontMatterPages = 0;
  for (const page of plan.pages.values()) {
    const target = join(outRoot, ...page.docsPath.slice(DOCS_ROOT.length + 1).split("/"));
    if (!page.output) {
      if (page.live) rmSync(target);
      continue;
    }
    const result = rewritePageLinks(readFileSync(target, "utf8"), { pageDocsPath: page.docsPath, root: repositoryRoot, baseurl, liveBaseurl: siteBase, plan });
    errors.push(...result.errors);
    rewrittenLinks += result.rewritten;
    let text = result.text;
    if (!page.frontMatter) {
      // A plain Markdown page is a GitHub document: Jekyll must render it as
      // a page (it copies a file with no front matter verbatim) and must not
      // read its text as Liquid (`${{ … }}` in a workflow example is prose).
      if (text.includes("{% endraw %}")) {
        errors.push(`${page.docsPath}: a plain Markdown page cannot contain {% endraw %}`);
        continue;
      }
      const heading = /^#\s+(.+?)\s*$/mu.exec(text)?.[1]?.replace(/[*_`]/gu, "");
      text = frontMatter({ layout: "default", page_class: "article", title: heading ?? page.docsPath.split("/").pop().replace(/\.md$/u, ""), permalink: page.permalink })
        + `{% raw %}\n${text}\n{% endraw %}\n`;
      frontMatterPages += 1;
    }
    writeFileSync(target, text);
  }
  if (errors.length > 0) fail(`${errors.length} link(s) name nothing:\n  ${errors.join("\n  ")}`);

  // The older URL shapes get real pages: a redirect header needs a plugin
  // this build does not load. Same shell as every page, so an old link lands
  // on something that looks like the site; a reader without scripts gets the
  // visible link.
  let redirectedPaths = 0;
  for (const [alias] of legacyAliases(plan)) {
    const permalink = landingPath(alias, plan);
    const directory = join(outRoot, ...alias.split("/").filter(Boolean));
    // The page's own source file may sit at this spelling (`docs/a/b.md` for
    // `/a/b.md`): Jekyll renders it at `/a/b/` and serves nothing there, and
    // a redirect folder cannot take a file's name.
    if (existsSync(directory) && !statSync(directory).isDirectory()) continue;
    mkdirSync(directory, { recursive: true });
    const target = siteUrlForPermalink(permalink, baseurl);
    const name = permalink.replace(/\/$/u, "").split("/").pop() || "home";
    writeMovedPage(directory, target, name);
    redirectedPaths += 1;
  }

  if (release !== null) {
    for (const page of [...plan.bySource.values()].filter((page) => page.live)) {
      const directory = join(outRoot, page.permalink.slice(1));
      mkdirSync(directory, { recursive: true });
      writeMovedPage(directory, siteUrlForPermalink(page.permalink, siteBase), page.artifact ? "the current guided example" : "the current page");
      redirectedPaths += 1;
    }
  }

  if (release === null) {
    mkdirSync(join(outRoot, VERSIONS_FOLDER), { recursive: true });
    writeFileSync(join(outRoot, VERSIONS_FOLDER, "index.md"), versionsPage(versions, baseurl));
    writeFileSync(join(outRoot, "versions.json"), `${JSON.stringify({ current: "main", versions: versions.map((version) => ({ version, path: `/${VERSIONS_FOLDER}/${version}/` })) }, null, 2)}\n`);
  }

  // Every coordinate a page reads comes from the repository's one
  // identity (the forge section) and the deployment's base path.
  const configPath = join(outRoot, "_config.yml");
  writeFileSync(configPath, configWith(readFileSync(configPath, "utf8"), {
    url: coordinates.siteOrigin,
    baseurl,
    repository: coordinates.repository,
    repository_url: coordinates.repositoryUrl,
    security_url: `${coordinates.repositoryUrl}/blob/${coordinates.defaultBranch}/SECURITY.md`,
    product_repository: coordinates.productRepository,
    product_repository_url: coordinates.productRepositoryUrl,
    docs_url: coordinates.docsUrl,
    preview_repository_url: coordinates.previewRepositoryUrl,
    versions_url: `${siteBase.replace(/\/$/u, "")}/${VERSIONS_FOLDER}/`,
    release_version: release ?? "",
    live_artifact_urls: Object.fromEntries(plan.artifacts.map((artifact) => [artifact.sourceEntry, siteUrlForPermalink(artifact.outputPath, siteBase)])),
  }));
  const markupModule = join(outRoot, ...BROWSER_MARKUP_MODULE.split("/"));
  mkdirSync(join(markupModule, ".."), { recursive: true });
  writeFileSync(markupModule, `// GENERATED from ${MARKUP_OWNER} by scripts/floor/site.mjs (types stripped); edit the owner.\n${stripTypeScriptTypes(readFileSync(join(repositoryRoot, MARKUP_OWNER), "utf8"))}`);
  // The floor pages read their data from floor/data; every build writes it
  // ({@link floorDataOf}), so a release snapshot is a whole site.
  const { atlas, status } = await floorData(repositoryRoot);
  mkdirSync(join(outRoot, "floor/data"), { recursive: true });
  writeFileSync(join(outRoot, "floor/data/atlas.json"), stableJson(atlas));
  writeFileSync(join(outRoot, "floor/data/status.json"), stableJson(status));
  // The design system's generated half: the token sheet, fonts, icon, mark
  // and figures, from their one owners (`site-design.mjs`).
  writeSiteDesign({ root: repositoryRoot, outRoot, baseurl });
  // Every stylesheet this source hands Jekyll reads the owner's tokens and
  // declares none of its own, and no layout, include or HTML page carries a
  // style or loads from elsewhere (`site-style.mjs`).
  const style = judgeSiteStyles({ root: repositoryRoot, sourceRoot: outRoot });
  if (style.findings.length > 0) fail(`${String(style.findings.length)} style finding(s): the site's sheets and markup read the one design system (scripts/floor/site-style.mjs):\n  ${style.findings.join("\n  ")}`);

  // Every site path a page or layout names must be one this source builds:
  // a page, a redirect, the versions page, a served file, or one Jekyll
  // writes itself. The built crawl (finish) judges the output again; this
  // check is what makes a release snapshot whole before it is ever merged.
  const built = new Set([...plan.byPermalink.keys(), ...plan.artifacts.map((artifact) => artifact.outputPath), ...legacyAliases(plan).map(([alias]) => alias), ...(release === null ? [`/${VERSIONS_FOLDER}/`] : [])]);
  const served = (sitePath) => {
    if (built.has(sitePath) || built.has(`${sitePath}/`) || JEKYLL_WRITES.has(sitePath)) return true;
    const relative = sitePath.replace(/^\/+/u, "");
    if (relative.split("/").some((segment) => /^[_.]/u.test(segment) && segment !== ".well-known")) return false;
    const file = join(outRoot, ...relative.split("/"));
    return existsSync(file) && (statSync(file).isFile() || existsSync(join(file, "index.html")));
  };
  const missing = [];
  const pagesAndLayouts = [
    ...[...plan.byPermalink.values()].filter((page) => !page.artifact).map((page) => ({ path: page.docsPath.slice(DOCS_ROOT.length + 1), url: page.permalink })),
    ...readdirSync(join(outRoot, "_layouts")).map((name) => ({ path: `_layouts/${name}`, url: null })),
  ];
  for (const { path, url } of pagesAndLayouts) {
    for (const target of siteLinkTargets(readFileSync(join(outRoot, ...path.split("/")), "utf8"), url)) {
      if (!served(target)) missing.push(`${path}: ${target}`);
    }
  }
  if (missing.length > 0) fail(`${String(missing.length)} site link(s) name a path this ${release === null ? "site" : `release ${release} snapshot`} does not build:\n  ${[...new Set(missing)].join("\n  ")}`);


  return {
    out: outRoot,
    baseurl,
    pages: [...plan.byPermalink.keys()].length,
    rewrittenLinks,
    frontMatterPages,
    artifacts: release === null ? plan.artifacts : [],
    redirectedPaths,
    versions,
    release,
  };
}

/** Build declared live artifacts from trusted source builders, then copy their complete fresh outputs. */
export async function assembleLiveArtifacts({ root, site, outRoot, baseurl, builders, statusFile, coordinates = COORDINATES }) {
  const repositoryRoot = resolveLocation(resolve(root), "artifact source checkout");
  const siteRoot = resolveLocation(resolve(site), "built site");
  if (!lstatSync(siteRoot, { throwIfNoEntry: false })?.isDirectory()) fail("live artifacts need an existing built site directory");
  const plan = sitePlan({ root: repositoryRoot, coordinates });
  if (plan.collisions.length > 0) fail(`live artifacts require a valid publish plan: ${plan.collisions.join("; ")}`);
  const output = requireNewOutput(repositoryRoot, outRoot);
  const overlap = identityOverlapIndex();
  if (overlap.overlaps(output, repositoryRoot) || overlap.overlaps(output, siteRoot)) fail("live artifact build output must be outside the checkout and built site");
  const work = plan.artifacts.map((artifact, index) => {
    const builder = Object.hasOwn(builders, artifact.sourceEntry) ? builders[artifact.sourceEntry] : undefined;
    if (typeof builder !== "function") fail(`no trusted builder owns live artifact ${artifact.sourceEntry}`);
    const destination = join(siteRoot, artifact.outputPath.slice(1));
    if (lstatSync(destination, { throwIfNoEntry: false }) !== undefined) fail(`live artifact destination already exists; existing work is preserved: ${artifact.outputPath}`);
    return { artifact, builder, destination, out: join(output, String(index)) };
  });
  // Validate the whole plan before the first producer writes anything.
  mkdirSync(output, { recursive: true });
  const artifacts = [];
  for (const entry of work) {
    const result = await entry.builder({ root: repositoryRoot, out: entry.out, baseurl: siteUrlForPermalink(entry.artifact.outputPath, baseurl).replace(/\/+$/u, ""), ...(statusFile === undefined ? {} : { statusFile }) });
    if (result === null || typeof result !== "object" || typeof result.out !== "string" || resolveLocation(resolve(result.out), "artifact result") !== entry.out) fail(`live artifact ${entry.artifact.sourceEntry} returned a different output; an uploaded bundle is not accepted`);
    if (!lstatSync(join(entry.out, "index.html"), { throwIfNoEntry: false })?.isFile()) fail(`live artifact ${entry.artifact.sourceEntry} did not build a regular index.html`);
    cpSync(entry.out, entry.destination, { recursive: true, errorOnExist: true, force: false, filter: (file, destination) => {
      const item = lstatSync(file);
      if (!item.isFile() && !item.isDirectory()) fail(`live artifact ${entry.artifact.sourceEntry} contains a non-regular output entry`);
      const path = relativePosix(siteRoot, destination);
      if (!servedStatic(path)) fail(`live artifact ${entry.artifact.sourceEntry} contains output Jekyll will omit: ${path}`);
      return true;
    } });
    artifacts.push({ sourceEntry: entry.artifact.sourceEntry, outputPath: entry.artifact.outputPath });
  }
  return { artifacts };
}

/**
 * Step 3 (see the header): merge each snapshot of `versionsDir` into
 * `site/v/<version>/`, then judge the whole output. Throws with every
 * unresolved link or design finding; answers the counts.
 */
export function finishSite({ site, baseurl, versionsDir = null, root = SITE_SOURCE_ROOT, coordinates = COORDINATES }) {
  const siteRoot = resolve(site);
  if (!existsSync(join(siteRoot, "index.html"))) fail(`${siteRoot} is not a built site (no index.html)`);
  const versions = readVersions(versionsDir);
  for (const version of versions) {
    const destination = join(siteRoot, VERSIONS_FOLDER, version);
    if (existsSync(destination)) fail(`the built site already holds /${VERSIONS_FOLDER}/${version}/: a snapshot never overwrites a page`);
    cpSync(join(versionsDir, version), destination, { recursive: true });
  }
  const listed = JSON.parse(readFileSync(join(siteRoot, "versions.json"), "utf8")).versions.map((entry) => entry.version);
  if (JSON.stringify(listed) !== JSON.stringify(versions)) {
    fail(`the source listed the versions [${listed.join(", ")}] but the snapshot folder holds [${versions.join(", ")}]: build both steps from one folder`);
  }

  const links = crawlSiteLinks({ siteRoot, baseurl });
  const design = siteCoverage(siteRoot, { root, baseurl, versions, coordinates });
  const findings = [
    // An allow-list judged on what was built: every HTML file Pages serves
    // carries the site's two policies first, whatever produced it.
    ...builtPolicyViolations({ siteRoot, baseurl, versions, root, coordinates }).map((finding) => `policy: ${finding}`),
    ...links.unresolved.map((entry) => `link: ${entry.page}: ${entry.href} → ${entry.resolved}`),
    ...[...design.missing].map(([name, pages]) => `design: .${name} has no CSS rule (${pages.slice(0, 3).join(", ")})`),
    ...[...design.unused].map(([name]) => `design: floor.css declares .${name} but no page uses it`),
  ];
  if (findings.length > 0) fail(`the built site refuses:\n  ${findings.join("\n  ")}`);
  return { pages: links.pages, links: links.links, versions, designPages: design.jekyllPages };
}

/**
 * Whether the whole URL `url` is `base` or lies under it: the same origin,
 * and the same path or a path below it (a trailing slash aside). A URL
 * that only shares a path with `base` on another host is not under it.
 */
export function urlUnder(url, base) {
  const target = new URL(url);
  const root = new URL(base);
  const path = target.pathname.replace(/\/+$/u, "");
  const rootPath = root.pathname.replace(/\/+$/u, "");
  return target.origin === root.origin && (path === rootPath || path.startsWith(`${rootPath}/`));
}

/**
 * The redirect for a whole URL under the old site `from`: where the landing
 * map (`landing`, plain `{ old path: new path }`, both URL-encoded by
 * `encodeURI`) sends its path under `to`,
 * or the same path, with the query and fragment kept. A URL outside `from`
 * (another host, a sibling path) answers `null`: the redirect site claims
 * nothing else. Self-contained: the organisation's `404.html` runs its very
 * source.
 */
export function redirectTarget(href, { from, to, landing }) {
  const url = new URL(href);
  const base = new URL(from);
  const basePath = base.pathname.replace(/\/+$/u, "");
  if (url.origin !== base.origin || (url.pathname !== basePath && !url.pathname.startsWith(`${basePath}/`))) return null;
  const rest = url.pathname.slice(basePath.length) || "/";
  // The map's spelling: the path decoded, then encoded as `encodeURI` does
  // (a browser escapes a few characters it does not).
  let key = rest;
  try {
    key = encodeURI(decodeURI(rest));
  } catch {
    // A malformed escape is a path no page has: it lands as written.
  }
  const own = (name) => Object.prototype.hasOwnProperty.call(landing, name);
  const landed = own(key) ? landing[key] : own(`${key}/`) ? landing[`${key}/`] : rest;
  return `${to.replace(/\/+$/u, "")}${landed}${url.search}${url.hash}`;
}

/**
 * `value` as JSON for a `<script>` element. Nothing is escaped here (the one
 * markup owner is `shared/markup.ts`): every string the redirect site embeds
 * is a URL the URL parser or `encodeURI` spelled, which holds no `<` or `>`,
 * so no `</script>` or `<!--` can occur. One that did would refuse the build.
 */
function scriptJson(value) {
  const json = JSON.stringify(value);
  if (/[<>]/u.test(json)) fail(`the redirect site would embed markup in a script: ${json}`);
  return json;
}

/**
 * THE ORGANISATION SITE'S TREE, at `out`: what `<owner>.github.io` serves for
 * the old base once the repository is renamed. Every path is computed from
 * the plan of the tree at `root` and the identity (`from`, `to`); nothing is
 * kept by hand.
 * - `<old base>/<path>/index.html` for every pretty path an old link may
 *   name (each page's URL and each landing-map entry, the old base's root
 *   among them): it redirects to `to` + {@link landingPath}, in one hop and
 *   without scripts too (`meta refresh`), keeps the query and fragment when
 *   scripts run, and names that exact target as its `rel=canonical`.
 * - `404.html`: Pages serves it for every other path (an asset, a `.md`
 *   spelling, a path without its slash); it runs {@link redirectTarget}
 *   over the embedded landing map. A 404 response has no canonical.
 * - `.nojekyll`: the tree is served as written.
 * The loop guard compares whole URLs: a `to` that is `from` or lies under it
 * (before the rename the old base IS the site) refuses.
 */
export function buildRedirectSite({ root, out, from = LEGACY_SITE_URL, to = SITE_URL }) {
  if (urlUnder(to, from)) {
    fail(`the site still answers at ${to}, which is ${from} or under it: there is nothing to redirect until the repository is renamed (a redirect would loop)`);
  }
  const plan = sitePlan({ root: resolve(root) });
  const landing = Object.fromEntries([...landingMap(plan)].map(([oldPath, newPath]) => [encodeURI(oldPath), encodeURI(newPath)]));
  const oldSite = new URL(from).href;
  const newSite = new URL(to).href;
  const oldBase = new URL(oldSite).pathname.split("/").filter(Boolean);
  const site = newSite.replace(/\/+$/u, "");
  const outRoot = resolve(out);
  rmSync(outRoot, { recursive: true, force: true });
  const head = (title) => `<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n<meta name="viewport" content="width=device-width, initial-scale=1">\n<title>${escapeHtml(title)}</title>\n`;
  const files = [];
  const oldPaths = [...new Set([...plan.byPermalink.keys(), ...Object.keys(landing)])].filter((path) => path.endsWith("/")).sort();
  for (const oldPath of oldPaths) {
    const segments = oldPath.split("/").filter(Boolean);
    if (segments.some((segment) => segment === "." || segment === "..")) fail(`the old path ${oldPath} is not a path under ${from}`);
    const target = `${site}${encodeURI(landingPath(oldPath, plan))}`;
    const file = join(outRoot, ...oldBase, ...segments, "index.html");
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, `${head("Bridlewise moved")}<meta http-equiv="refresh" content="0; url=${escapeHtml(target)}">\n<link rel="canonical" href="${escapeHtml(target)}">\n`
      + `<script>location.replace(${scriptJson(target)} + location.search + location.hash);</script>\n</head>\n<body>\n<p>This page moved to <a href="${escapeHtml(target)}">${escapeHtml(target)}</a>.</p>\n</body>\n</html>\n`);
    files.push(file);
  }
  const fallback = join(outRoot, "404.html");
  writeFileSync(fallback, `${head("Bridlewise moved")}<meta name="robots" content="noindex">\n`
    + `<script>\n${redirectTarget.toString()}\nvar target = redirectTarget(location.href, ${scriptJson({ from: oldSite, to: newSite, landing })});\nif (target !== null) location.replace(target);\n</script>\n`
    + `</head>\n<body>\n<p>Bridlewise moved to <a href="${escapeHtml(to)}">${escapeHtml(to)}</a>.</p>\n</body>\n</html>\n`);
  files.push(fallback);
  const nojekyll = join(outRoot, ".nojekyll");
  writeFileSync(nojekyll, "");
  files.push(nojekyll);
  return { out: outRoot, from, to, files };
}
