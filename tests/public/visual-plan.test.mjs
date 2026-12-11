// The visual regression plan (scripts/visual/plan.ts): the matrix, the shot
// names and the gate, each refusal planted. What a page must hold is the
// rendered table's (scripts/rendered/rules.ts).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";

import { parse } from "yaml";

import { createPathLocator, resolveLocation } from "../../engine/src/filesystem/path-identity.ts";
import { createTempDir } from "../../engine/test/support/temp-dir.ts";
import { gate, PAGES, shotName, shots, THEMES, VIEWPORTS } from "../../scripts/visual/plan.ts";
import { SITE_THEME_STORAGE as THEME_STORAGE } from "../../shared/site-page.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");

function createVisualFixture(prefix) {
  const dir = createTempDir(prefix);
  const locations = createPathLocator();
  assert.equal(
    locations.atOrUnder(locations.locate(resolveLocation(dir)), locations.locate(resolveLocation(join(ROOT, "engine")))),
    false,
    "Visual fixtures stay outside the runtime configuration root",
  );
  return dir;
}

test("the matrix covers every key page in both themes at desktop, tablet and phone widths, one name per shot", () => {
  assert.deepEqual([...THEMES], ["logbook", "carbon"]);
  assert.deepEqual(VIEWPORTS.map((v) => v.width), [1440, 768, 390]);
  const all = shots();
  assert.equal(all.length, PAGES.length * THEMES.length * VIEWPORTS.length);
  const names = all.map(shotName);
  assert.equal(new Set(names).size, names.length, "every shot has its own file");
  assert.equal(shotName({ page: "/", theme: "logbook", viewport: VIEWPORTS[0] }), "home--logbook--desktop.png");
  assert.equal(shotName({ page: "/floor/status/", theme: "carbon", viewport: VIEWPORTS[2] }), "floor-status--carbon--phone.png");
});

test("the theme the shots choose is the one the site's own script reads", () => {
  const script = readFileSync(join(ROOT, "docs/assets/js/site.js"), "utf8");
  // The pre-paint theme is a file the layout loads in its head (the page's policy runs no inline script).
  const prePaint = readFileSync(join(ROOT, "docs/assets/js/theme.js"), "utf8");
  assert.ok(script.includes(`"${THEME_STORAGE.key}"`) && prePaint.includes(`"${THEME_STORAGE.key}"`));
  assert.ok(prePaint.includes(`=== "${THEME_STORAGE.carbon}"`));
  assert.match(readFileSync(join(ROOT, "docs/_layouts/default.html"), "utf8"), /<script src="\{\{ '\/assets\/js\/theme\.js' \| relative_url \}\}"><\/script>/u);
});

test("a screenshot failure identifies the observation and preserves the browser error", async (t) => {
  const { chromium } = await import("playwright");
  const { run } = await import("../../scripts/visual/screens.ts");
  const dir = createVisualFixture("visual-capture-");
  writeFileSync(join(dir, "index.html"), "<title>Capture fixture</title>");
  const captures = shots(["/"]);
  const options = { base: dir, head: dir, baseurl: "", out: join(dir, "report"), changeDeclared: false, pages: ["/"] };
  const error = new Error("Screenshot unavailable");
  const message = t.mock.method(console, "error", () => {});
  let failAt;
  let attempts;
  const page = {
    goto: () => ({ ok: () => true }),
    evaluate() {},
    addStyleTag() {},
    locator() {},
    async screenshot() {
      attempts += 1;
      if (attempts === failAt) throw error;
      return Buffer.from("same image");
    },
  };
  t.mock.method(chromium, "launch", () => ({
    newPage: () => page,
    newContext: () => ({ addInitScript() {}, newPage: () => page, close() {} }),
    close() {},
  }));

  for (const [attempt, observation, completed] of [[1, "first head", 0], [2, "second head", 0], [6, "base", 1]]) {
    failAt = attempt;
    attempts = 0;
    message.mock.resetCalls();
    await assert.rejects(run(options), (actual) => actual === error);
    assert.equal(attempts, attempt);
    assert.equal(existsSync(join(options.out, "result.json")), false);
    const shot = captures[completed];
    assert.deepEqual(message.mock.calls.map((call) => call.arguments), [[
      "Screenshot capture failed", JSON.stringify({
        shot: shotName(shot), observation, viewport: { width: shot.viewport.width, height: shot.viewport.height }, completedComparisons: completed,
      }),
    ]]);
  }

  attempts = 0;
  failAt = undefined;
  message.mock.resetCalls();
  const result = await run(options);
  assert.equal(result.pass, true);
  assert.deepEqual(result.comparisons.map((entry) => entry.name), captures.map(shotName));
  assert.equal(attempts, captures.length * 3);
  assert.equal(message.mock.callCount(), 0);
});

const shot = (name, verdict) => ({ name, verdict, changedPixels: verdict === "changed" ? 10 : 0, totalPixels: verdict === "changed" ? 100 : 0 });

test("the gate: unchanged passes; a change passes only when declared; an unstable shot always refuses", () => {
  assert.deepEqual(gate([shot("a", "same"), shot("b", "same")], { changeDeclared: false }), { pass: true, reasons: [] });
  for (const verdict of ["changed", "added", "removed"]) {
    const undeclared = gate([shot("a", "same"), shot("b", verdict)], { changeDeclared: false });
    assert.equal(undeclared.pass, false, verdict);
    assert.match(undeclared.reasons[0], /visual-change/u);
    assert.equal(gate([shot("b", verdict)], { changeDeclared: true }).pass, true, `${verdict}, declared`);
  }
  const unstable = gate([shot("a", "unstable")], { changeDeclared: true });
  assert.equal(unstable.pass, false);
  assert.match(unstable.reasons[0], /nondeterministic/u);
});

test("the Pages workflow compares both site builds and uses the review label as its declaration", () => {
  const workflow = parse(readFileSync(join(ROOT, ".github/workflows/pages.yml"), "utf8"));
  const job = workflow.jobs.visual;
  assert.ok(job, "the visual job exists");
  assert.match(job.if, /pull_request/u);
  assert.match(job.if, /merge_group/u);
  const runs = job.steps.map((step) => step.run ?? "").join("\n");
  assert.match(runs, /node scripts\/visual\/screens\.ts --base _visual\/base --head _visual\/head/u);
  assert.match(runs, /"visual-change"/u);
  assert.match(runs, /visual_base_unbuildable/u, "an unbuildable base is a typed refusal, never a skipped comparison");
  assert.doesNotMatch(runs, /build-floor-data/u, "no live floor snapshot enters a picture: each source step writes its own offline one");
});

test("a reviewer's label re-judges the check: label events trigger it, and the labels are read live for every event", () => {
  const workflow = parse(readFileSync(join(ROOT, ".github/workflows/pages.yml"), "utf8"));
  assert.deepEqual([...workflow.on.pull_request.types].sort(), ["labeled", "opened", "ready_for_review", "reopened", "synchronize", "unlabeled"]);
  const job = workflow.jobs.visual;
  const visual = new Script(job.if);
  const build = new Script(workflow.jobs.build.if);
  // These two guards use Boolean comparisons shared with JavaScript. Use
  // canonical event and label spellings from the webhook payload.
  function expectJobs(eventName, event, wantVisual, wantBuild) {
    const context = { always: () => true, github: { event_name: eventName,
      event: { repository: { visibility: "public" }, ...event } } };
    const subject = JSON.stringify({ eventName, ...event });
    assert.equal(visual.runInNewContext(context), wantVisual, `visual on ${subject}`);
    assert.equal(build.runInNewContext(context), wantBuild, `build on ${subject}`);
  }
  for (const draft of [true, false]) {
    const pull_request = { draft };
    for (const action of ["opened", "synchronize", "reopened"]) {
      expectJobs("pull_request", { action, pull_request }, !draft, true);
    }
    for (const action of ["labeled", "unlabeled"]) {
      expectJobs("pull_request", { action, pull_request, label: { name: "visual-change" } }, true, false);
      expectJobs("pull_request", { action, pull_request, label: { name: "documentation" } }, false, false);
    }
  }
  expectJobs("pull_request", { action: "ready_for_review", pull_request: { draft: false } }, true, true);
  expectJobs("merge_group", { action: "checks_requested" }, true, true);
  expectJobs("push", {}, false, true);
  expectJobs("workflow_dispatch", {}, false, true);
  const preview = workflow.jobs.build.steps.find((step) => step.uses?.startsWith("actions/upload-pages-artifact@"));
  assert.equal(preview?.with?.path, "./_site", "the draft build publishes the complete rendered site");

  const declared = job.steps.find((step) => step.id === "declared");
  assert.doesNotMatch(JSON.stringify(declared), /pull_request\.labels/u, "never the payload's labels: they are the labels at the event, and a re-run reuses them");
  // Only the external label lookup is simulated. Run the published shell step
  // so an event-specific early exit or misplaced condition is observable.
  const fakeGh = `gh() {
    printf '%s\\n' "$@" >&2
    if [ "$READ_FAILED" = yes ]; then return 22; fi
    printf '%s' "$MATCHES"
  }`;
  const dir = createVisualFixture("visual-label-step-");
  const output = join(dir, "output");
  function lookup(event, number, ref, matches, readFailed = false) {
    writeFileSync(output, "");
    return spawnSync("bash", ["-eo", "pipefail", "-s"], {
      input: `${fakeGh}\n${declared.run}`, encoding: "utf8", timeout: 5_000,
      env: { PATH: process.env.PATH, GITHUB_EVENT_NAME: event, PR_NUMBER: number, GITHUB_REF: ref,
        GITHUB_REPOSITORY: "example/fixture", GITHUB_OUTPUT: output, MATCHES: matches, READ_FAILED: readFailed ? "yes" : "no" },
    });
  }
  for (const [event, number, ref] of [["pull_request", "18", ""], ["merge_group", "", "refs/heads/gh-readonly-queue/main/pr-18-abc"]]) {
    for (const matches of ["", "visual-change", "visual-change\nvisual-change"]) {
      const run = lookup(event, number, ref, matches);
      assert.equal(run.status, 0, run.stderr);
      assert.equal(readFileSync(output, "utf8").trim(), `flag=${matches ? "--change-declared" : ""}`);
      const args = run.stderr.trim().split("\n");
      assert.equal(args[0], "api");
      assert.ok(args.includes("--paginate"), "the lookup covers every page");
      assert.ok(args.includes("repos/example/fixture/issues/18/labels"));
      assert.equal(args[args.indexOf("--jq") + 1], '.[] | select(.name == "visual-change") | .name');
    }
  }
  const missing = lookup("merge_group", "", "refs/heads/gh-readonly-queue/main/other", "visual-change");
  assert.notEqual(missing.status, 0);
  assert.match(missing.stdout, /visual_pull_request_unknown/u);
  assert.equal(missing.stderr, "", "no label request is made for an unidentified pull request");
  const failed = lookup("pull_request", "18", "", "", true);
  assert.notEqual(failed.status, 0);
  assert.equal(readFileSync(output, "utf8"), "", "a failed read cannot emit a declaration");
});
