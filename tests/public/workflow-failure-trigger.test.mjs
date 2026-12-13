import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { parseDocument } from "yaml";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const document = parseDocument(readFileSync(resolve(ROOT, ".github/workflows/workflow-failure-issue.yml"), "utf8"));
assert.deepEqual(document.errors, []);
const WORKFLOW = document.toJS();
const TRIGGER = WORKFLOW.on.workflow_run;
const REPORT = WORKFLOW.jobs.report;

// This caller deliberately uses the JavaScript-compatible equality/Boolean
// subset of GitHub expressions. Execute its actual condition with synthetic
// event data; broader GitHub expression semantics are outside this test.
const CONDITION = new Script(REPORT.if ?? "true");
function allocates(run, { action = "completed", condition = CONDITION } = {}) {
  return TRIGGER.types.includes(action)
    && (TRIGGER.branches === undefined || TRIGGER.branches.includes(run.head_branch))
    && Boolean(condition.runInNewContext({ github: { event: { workflow_run: run } } }));
}

test("the failure reporter listens to completed workflows on all branches", () => {
  assert.deepEqual(TRIGGER.types, ["completed"]);
  assert.equal(TRIGGER.branches, undefined);
  assert.equal(TRIGGER["branches-ignore"], undefined);
  assert.equal(REPORT.uses, "./.github/workflows/reusable-workflow-failure.yml");
  assert.equal(TRIGGER.workflows.includes(WORKFLOW.name), false, "the reporter must not report on itself");
});

test("main pushes, dispatches, scheduled scans and site rebuilds retain failure and recovery", () => {
  for (const event of ["push", "workflow_dispatch", "schedule", "workflow_run"]) {
    for (const conclusion of ["failure", "success"]) {
      assert.equal(allocates({ event, conclusion, head_branch: "main" }), true, `${event}/${conclusion}`);
    }
  }
});

test("each watched workflow keeps issue handling for its actionable events", () => {
  const sources = readdirSync(resolve(ROOT, ".github/workflows"))
    .filter((name) => /\.ya?ml$/u.test(name))
    .map((name) => {
      const source = parseDocument(readFileSync(resolve(ROOT, ".github/workflows", name), "utf8"));
      assert.deepEqual(source.errors, [], name);
      return { name, workflow: source.toJS() };
    });
  for (const name of TRIGGER.workflows) {
    const matches = sources.filter((source) => source.workflow.name === name);
    assert.equal(matches.length, 1, `the watched workflow ${name} must have one source`);
    const source = matches[0];
    const events = typeof source.workflow.on === "string" ? [source.workflow.on]
      : Array.isArray(source.workflow.on) ? source.workflow.on : Object.keys(source.workflow.on);
    for (const event of events.filter((event) => event !== "merge_group")) {
      for (const conclusion of ["failure", "success"]) {
        assert.equal(allocates({ event, conclusion, head_branch: "main" }), true, `${source.name}/${event}/${conclusion}`);
      }
    }
  }
});

test("same-repository and fork PR failures and recoveries reach the existing handler", () => {
  for (const head_repository of [{ full_name: "owner/repo" }, { full_name: "fork/repo" }]) {
    for (const head_branch of ["topic", "main"]) {
      for (const conclusion of ["failure", "success"]) {
        assert.equal(allocates({ event: "pull_request", head_branch, head_repository, conclusion }), true);
      }
    }
  }
});

test("merge groups and non-actionable conclusions skip the reporter before allocation", () => {
  for (const conclusion of ["success", "failure"]) {
    assert.equal(allocates({ event: "merge_group", conclusion, head_branch: "gh-readonly-queue/main/pr-42" }), false);
  }
  for (const conclusion of ["cancelled", "skipped", "timed_out", "action_required", "neutral", "stale", null]) {
    assert.equal(allocates({ event: "pull_request", conclusion, head_branch: "topic" }), false);
  }
});

test("the actual job guard excludes a completed merge group while pending events never dispatch", () => {
  const run = { event: "merge_group", conclusion: "failure", head_branch: "gh-readonly-queue/main/pr-42" };
  assert.equal(allocates(run, { condition: new Script("true") }), true);
  assert.equal(allocates(run), false);
  assert.equal(allocates({ ...run, event: "push", head_branch: "main" }, { action: "requested" }), false);
});
