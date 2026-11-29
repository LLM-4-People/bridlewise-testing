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
function allocates(run, { action = "completed", trigger = TRIGGER, condition = CONDITION } = {}) {
  return trigger.types.includes(action)
    && (trigger.branches === undefined || trigger.branches.includes(run.head_branch))
    && Boolean(condition.runInNewContext({ github: { event: { workflow_run: run } } }));
}

test("the failure reporter listens only to completed main-branch workflows", () => {
  assert.deepEqual(TRIGGER.types, ["completed"]);
  assert.deepEqual(TRIGGER.branches, ["main"]);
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

test("every watched workflow retains all its declared main-event outcomes", () => {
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
    // PR and queue outcomes belong on their pull request; every other event
    // this caller actually watches must still report a main incident.
    for (const event of events.filter((event) => event !== "pull_request" && event !== "merge_group")) {
      for (const conclusion of ["failure", "success"]) {
        assert.equal(allocates({ event, conclusion, head_branch: "main" }), true, `${source.name}/${event}/${conclusion}`);
      }
    }
  }
});

test("PR, queue, fork-PR and cancelled completions allocate no reporter", () => {
  for (const run of [
    { event: "pull_request", conclusion: "failure", head_branch: "topic" },
    { event: "pull_request", conclusion: "success", head_branch: "main", head_repository: { full_name: "outsider/fork" } },
    { event: "merge_group", conclusion: "failure", head_branch: "gh-readonly-queue/main/pr-42" },
    { event: "merge_group", conclusion: "success", head_branch: "main" },
    { event: "push", conclusion: "cancelled", head_branch: "main" },
    { event: "workflow_run", conclusion: "skipped", head_branch: "main" },
    { event: "push", conclusion: null, head_branch: "main" },
    { event: "workflow_call", conclusion: "failure", head_branch: "main" },
  ]) assert.equal(allocates(run), false, JSON.stringify(run));
});

test("other branches and unfinished event types are excluded before job allocation", () => {
  for (const event of ["push", "workflow_dispatch", "schedule", "workflow_run"]) {
    assert.equal(allocates({ event, conclusion: "failure", head_branch: "topic" }), false, event);
    assert.equal(allocates({ event, conclusion: "success", head_branch: "main" }, { action: "requested" }), false, event);
  }
});

test("the independent branch and job guards each stop a planted unwanted allocation", () => {
  const fork = { event: "pull_request", conclusion: "failure", head_branch: "main", head_repository: { full_name: "outsider/fork" } };
  assert.equal(allocates(fork), false);
  assert.equal(allocates(fork, { condition: new Script("true") }), true, "removing the actual job guard reintroduces fork-PR reporter allocation");

  const topic = { event: "push", conclusion: "failure", head_branch: "topic" };
  assert.equal(allocates(topic), false);
  assert.equal(allocates(topic, { trigger: { ...TRIGGER, branches: undefined } }), true, "removing the actual branch filter reintroduces topic reporter allocation");
});
