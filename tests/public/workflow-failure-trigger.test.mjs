import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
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

test("a visual-only Pages success leaves the failed site build issue open until a full recovery", () => {
  const reporter = parseDocument(readFileSync(resolve(ROOT, ".github/workflows/reusable-workflow-failure.yml"), "utf8")).toJS();
  const pages = parseDocument(readFileSync(resolve(ROOT, ".github/workflows/pages.yml"), "utf8")).toJS();
  assert.equal(reporter.jobs.report.env.RUN_ATTEMPT, "${{ github.event.workflow_run.run_attempt }}");
  const report = reporter.jobs.report.steps.find((step) => step.name === "Report failure or recovery").run;
  // Execute the real report step. Only the issue store and Actions job list
  // are simulated. A wrong attempt path or unsupported gh call fails closed.
  const fakeGh = `gh() {
    case "$1 $2" in
      "issue list") printf '%s' "$OPEN_ISSUES" ;;
      "issue create") echo created >&2; echo https://example.invalid/issues/12 ;;
      "issue comment") echo commented >&2 ;;
      "issue close") echo closed >&2 ;;
      "api "*)
        case "$*" in
          *"repos/example/project/labels/ci-failure"*) ;;
          *"repos/example/project/actions/runs/100/jobs?filter=latest"*) echo "Build the site" ;;
          *"repos/example/project/actions/runs/$RUN_ID/attempts/2/jobs?per_page=100"*)
            [[ " $* " == *" --paginate "* ]] || return 20
            while [[ "$1" != "--jq" && "$#" -gt 0 ]]; do shift; done
            [[ "$#" -eq 2 ]] || return 21
            jq -r "$2" <<< "$ACTUAL_JOBS"
            ;;
          *) return 22 ;;
        esac ;;
      *) return 23 ;;
    esac
  }`;
  function run(runId, conclusion, buildConclusion, open) {
    const jobs = [{ name: pages.jobs.build.name, status: "completed", conclusion: buildConclusion },
      { name: pages.jobs.visual.name, status: "completed", conclusion: "success" }];
    const result = spawnSync("bash", ["-s"], {
      input: `${fakeGh}\n${report}`, encoding: "utf8", timeout: 5000,
      env: { PATH: process.env.PATH, GH_REPO: "example/project", EVENT: "pull_request", PR_NUMBER: "42",
        RUN_ID: String(runId), RUN_ATTEMPT: "2", RUN_NAME: pages.name, RUN_CONCLUSION: conclusion,
        RUN_URL: `https://example.invalid/actions/runs/${runId}`, HEAD_SHA: "a".repeat(40),
        OPEN_ISSUES: JSON.stringify(open ? [{ number: 12, title: `Workflow failure: ${pages.name} on PR #42` }] : []),
        ACTUAL_JOBS: JSON.stringify({ jobs }) },
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stderr.trim().split("\n").filter(Boolean);
  }
  assert.deepEqual(run(100, "failure", "failure", false), ["created"]);
  assert.deepEqual(run(101, "success", "skipped", true), []);
  assert.deepEqual(run(102, "success", "success", true), ["commented", "closed"]);
});
