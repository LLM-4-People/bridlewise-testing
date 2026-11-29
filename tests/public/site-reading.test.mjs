// The reading page: every documentation page carries the docs navigation,
// its own sections ("On this page") and, for a decision record, a header read
// from the record's front matter. The vocabularies come from their owners.
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { parse as parseYaml } from "yaml";
import { generatedRepositoryIdentity, COORDINATES, siteCoordinates } from "../../scripts/floor/repository.mjs";
import { run as buildSite } from "../../scripts/build-site.mjs";
import { buildSiteSource } from "../../scripts/floor/site.mjs";
import { rewriteTarget, sitePlan, sitePolicyResolver } from "../../scripts/floor/site-pages.mjs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { DECISION_IMPLEMENTATIONS, DECISION_STATUSES } from "../../engine/scripts/verification/tracker-entries.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (path) => readFileSync(join(ROOT, path), "utf8");

/** The offset of each needle in `text`, each found, in the order given (an absent needle fails, never reads as -1). */
function inOrder(text, needles, message) {
  let from = 0;
  for (const needle of needles) {
    const at = text.indexOf(needle, from);
    assert.ok(at >= 0, `${message}: ${JSON.stringify(needle)} is missing, or comes before ${JSON.stringify(needles[needles.indexOf(needle) - 1] ?? "the start")}`);
    from = at + needle.length;
  }
}

/** The text between `start` and the first `end` after it; both must be there. */
function between(text, start, end) {
  const from = text.indexOf(start);
  assert.ok(from >= 0, `${JSON.stringify(start)} is in the text`);
  const to = text.indexOf(end, from);
  assert.ok(to > from, `${JSON.stringify(end)} follows ${JSON.stringify(start)}`);
  return text.slice(from, to);
}

test("a reading page wraps its content in the docs navigation, the page and its sections", () => {
  const layout = read("docs/_layouts/default.html");
  const reading = between(layout, '<div class="reading">', "{% else %}");
  inOrder(reading, ["{% include docs-nav.html %}", '<article class="doc">'], "the docs navigation comes first");
  inOrder(reading, ["{% include record-head.html %}", "{{ content }}"], "a record's header precedes its text");
  assert.match(reading, /\{% include page-toc\.html content=content %\}/u);
  assert.match(read("docs/_includes/docs-nav.html"), /site\.data\.navigation\.sections/u, "the docs navigation is the one navigation source");
  assert.match(layout, /\{%- capture page_title -%\}\{% if page\.title %\}/u, "a page without a title is named by its first heading");
});

test("the record header names every implementation state the decision format allows, and every status", () => {
  const head = read("docs/_includes/record-head.html");
  const named = [...head.matchAll(/\{%- when "([a-z-]+)" -%\}/gu)].map((match) => match[1]);
  assert.deepEqual([...named].sort(), [...DECISION_IMPLEMENTATIONS].sort());
  const css = read("docs/assets/css/style.css");
  for (const state of [...DECISION_IMPLEMENTATIONS, ...DECISION_STATUSES]) {
    assert.match(css, new RegExp(`\\.state\\[data-state="${state}"\\]`, "u"), `${state} has its state ink`);
  }
});

test("the on-this-page list reads the rendered second-level headings and appears only for a page with sections", () => {
  const toc = read("docs/_includes/page-toc.html");
  assert.match(toc, /include\.content \| split: '<h2 id="'/u);
  assert.match(toc, /toc_parts\.size > 3/u, "three sections or more");
  const markup = between(toc, "<nav", "</nav>").replace(/\{%[\s\S]*?%\}|\{\{[\s\S]*?\}\}/gu, "");
  assert.match(markup, /class="page-toc-title"/u);
  assert.doesNotMatch(markup, /<h[1-6]/u, "the list's own title is not a heading: the page keeps one outline");
});


test("the shared repository reader uses the requested source and preserves its no-argument caller", () => {
  const scratch = mkdtempSync(join(tmpdir(), "site-identity-two-root-"));
  const original = generatedRepositoryIdentity();
  try {
    for (const [folder, name] of [["one", "one-repo"], ["two", "two-repo"]]) {
      const root = join(scratch, folder);
      mkdirSync(join(root, ".github/forge"), { recursive: true });
      const identity = { ...original, name, fullName: `${original.owner}/${name}`, webUrl: `https://github.com/${original.owner}/${name}` };
      writeFileSync(join(root, ".github/forge/repository-identity.json"), JSON.stringify(identity));
      assert.deepEqual(generatedRepositoryIdentity(root), identity);
    }
    assert.notDeepEqual(generatedRepositoryIdentity(join(scratch, "one")), generatedRepositoryIdentity(join(scratch, "two")));
    assert.deepEqual(generatedRepositoryIdentity(), original);
    assert.deepEqual(generatedRepositoryIdentity(ROOT), original);
    assert.equal(COORDINATES.repository, original.fullName);
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});

test("the declared demo has one live producer while current documentation keeps its existing routes", () => {
  const plan = sitePlan({ root: ROOT });
  assert.deepEqual(plan.collisions, []);
  assert.equal(plan.bySource.get("docs/index.md").permalink, "/");
  assert.equal(plan.bySource.get("docs/quickstart.md").permalink, "/quickstart/");
  assert.equal(plan.byPermalink.get("/run/").docsPath, "src/demo/index.html");
  assert.equal(plan.byPermalink.get("/run/").artifact, true);
  assert.equal(existsSync(join(ROOT, "docs/run/index.html")), false);
  const snapshot = sitePlan({ root: ROOT, snapshot: true });
  assert.equal(snapshot.bySource.get("src/demo/index.html").output, false);
  assert.equal(snapshot.byPermalink.has("/run/"), false);
});

test("trusted artifact policy applies only to the live namespace; historical snapshots retain their own ordinary scope", () => {
  for (const baseurl of ["", "/preview"]) {
    const coordinates = siteCoordinates({ ...generatedRepositoryIdentity(), pagesUrl: "https://external.example/", pagesBasePath: "" });
    const policy = sitePolicyResolver({ root: ROOT, baseurl, versions: ["9.8.7"], coordinates });
    assert.deepEqual(policy(`${baseurl}/run/`), { baseurl: `${baseurl}/run`, connections: "none", surface: "cockpit", cspRequired: true });
    assert.equal(policy(`${baseurl}/runner/`).connections, "site");
    assert.deepEqual(policy(`${baseurl}/v/9.8.7/run/`), { baseurl: `${baseurl}/v/9.8.7`, connections: "site", surface: "site", cspRequired: true });
    assert.throws(() => policy(`${baseurl}/v/8.0.0/run/`), /unverified documentation version/u);
    if (baseurl !== "") assert.throws(() => policy("/sibling/run/"), /outside deployment/u);
  }
});

test("release source preserves the versioned demo entry as a visible live link and query/hash-preserving redirect without a replay bundle", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "site-release-demo-"));
  try {
    for (const base of ["", "/preview"]) {
      const out = join(scratch, base === "" ? "root" : "prefix");
      const result = await buildSiteSource({ root: ROOT, out, baseurl: `${base}/v/9.8.7`, release: "9.8.7", floorData: async () => ({ atlas: {}, status: {} }) });
      assert.deepEqual(result.artifacts, []);
      const config = parseYaml(readFileSync(join(out, "_config.yml"), "utf8"));
      assert.equal(config.live_artifact_urls["src/demo/index.html"], `${base}/run/`);
      assert.equal(config.baseurl, `${base}/v/9.8.7`);
      const moved = readFileSync(join(out, "run/index.html"), "utf8");
      assert.ok(moved.includes(`href="${base}/run/"`));
      assert.ok(moved.includes("This page moved to"));
      assert.match(moved, /layout: "default"/u);
      const script = readFileSync(join(out, "run/moved.js"), "utf8");
      let destination;
      Function("location", script)({ search: "?view=embedded", hash: "#edit", replace: (value) => { destination = value; } });
      assert.equal(destination, `${base}/run/?view=embedded#edit`);
      assert.equal(existsSync(join(out, "run/assets")), false);
      assert.equal(existsSync(join(out, "run/public-replay.json")), false);
      assert.equal(existsSync(join(out, "run/replay-manifest.json")), false);
      assert.ok(readFileSync(join(out, "index.md"), "utf8").includes("site.release_version"));
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});


test("source artifact links preserve their query and fragment and point at the live base from a snapshot", () => {
  for (const snapshot of [false, true]) {
    const plan = sitePlan({ root: ROOT, snapshot });
    const result = rewriteTarget("../src/demo/index.html?view=embedded#event", { root: ROOT, pageDocsPath: "docs/index.md", baseurl: snapshot ? "/preview/v/9.8.7" : "/preview", liveBaseurl: "/preview", plan });
    assert.deepEqual(result, { target: "/preview/run/?view=embedded#event" });
    assert.deepEqual(rewriteTarget("quickstart.md?mode=first#setup", { root: ROOT, pageDocsPath: "docs/index.md", baseurl: snapshot ? "/preview/v/9.8.7" : "/preview", liveBaseurl: "/preview", plan }), { target: `${snapshot ? "/preview/v/9.8.7" : "/preview"}/quickstart/?mode=first#setup` });
  }
});


test("the live workflow supplies one observed ledger before its one source build, while Visual remains offline", () => {
  const workflow = parseYaml(read(".github/workflows/pages.yml"));
  const build = Object.values(workflow.jobs).find((job) => job.steps?.some((step) => step.run?.includes("--floor-data")));
  assert.ok(build, "the real Pages build binds its staged floor snapshot");
  const producers = build.steps.filter((step) => step.run?.includes("scripts/build-floor-data.mjs"));
  const consumers = build.steps.filter((step) => step.run?.includes("scripts/build-site.mjs source"));
  assert.equal(producers.length, 1);
  assert.equal(consumers.length, 1);
  assert.ok(build.steps.indexOf(producers[0]) < build.steps.indexOf(consumers[0]));
  assert.equal(producers[0].env.GH_TOKEN, "${{ github.token }}");
  assert.equal(consumers[0].env?.GH_TOKEN, undefined, "the replay builder needs the snapshot, not the credential");
  assert.ok(producers[0].run.includes('"$RUNNER_TEMP/bridlewise-observed-floor"'));
  assert.ok(consumers[0].run.includes('--floor-data "$RUNNER_TEMP/bridlewise-observed-floor"'));
  for (const job of Object.values(workflow.jobs).filter((job) => job !== build)) {
    for (const step of job.steps ?? []) assert.ok(!step.run?.includes("--floor-data"), "other site jobs retain the default offline producer");
  }
});


test("the normal source command preserves an overlapping ledger input before any output effect, including aliases", async () => {
  const scratch = mkdtempSync(join(tmpdir(), "site-input-output-overlap-"));
  try {
    const out = join(scratch, "output");
    const staged = join(out, "observed");
    mkdirSync(staged, { recursive: true });
    const marker = join(staged, "status.json");
    writeFileSync(marker, "an input that must remain byte-exact");
    const alias = join(scratch, "alias");
    symlinkSync(staged, alias, "dir");
    for (const input of [staged, alias]) {
      await assert.rejects(buildSite({ verb: "source", options: { "--out": out, "--baseurl": "/preview", "--floor-data": input } }), /Floor data and site output must be disjoint/u);
      assert.equal(readFileSync(marker, "utf8"), "an input that must remain byte-exact");
      assert.equal(existsSync(join(out, "_config.yml")), false);
    }
  } finally { rmSync(scratch, { recursive: true, force: true }); }
});
