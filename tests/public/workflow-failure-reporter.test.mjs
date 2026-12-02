import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { parseDocument } from "yaml";
import { createRepositoryLocalTemporaryDirectory, removeRepositoryLocalTemporaryDirectory } from "../../engine/test/support/repository-local-temporary.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const WORKFLOW = parseDocument(readFileSync(join(ROOT, ".github/workflows/reusable-workflow-failure.yml"), "utf8")).toJS();
const STEP = WORKFLOW.jobs.report.steps.find((step) => step.name === "Report failure or recovery").run;
const REPO = "example/reporter-fixture";
const ACTOR = "fixture-installation[bot]";
const SHA = "a".repeat(40);

function run(id, options = {}) {
  return { id, workflow_id: 7, name: "CI", run_number: id, run_attempt: 1, head_sha: SHA,
    head_branch: "main", repository: { full_name: REPO }, head_repository: { full_name: REPO },
    pull_requests: [], status: "completed", conclusion: "failure", event: "push",
    html_url: `https://github.com/${REPO}/actions/runs/${id}`, ...options };
}

function body(source, jobs = "Engine suite") {
  const scope = source.pull_requests.length ? `PR #${source.pull_requests[0].number}` : `branch ${source.head_branch}`;
  return ["## Failed workflow", "", `- Workflow: ${source.name}`, `- Repository: ${REPO}`, `- Scope: ${scope}`,
    `- Commit: ${source.head_sha}`, `- Event: ${source.event}`, `- Run: ${source.html_url}`, `- Failed jobs: ${jobs}`, "",
    "This issue is opened by the reusable failure reporter. It closes automatically when the same workflow succeeds for the same branch or pull request."].join("\n");
}

function issue(number, source = run(1), options = {}) {
  const scope = source.pull_requests.length ? `PR #${source.pull_requests[0].number}` : `branch ${source.head_branch}`;
  return { number, title: `Workflow failure: ${source.name} on ${scope}`, body: body(source), state: "open",
    user: { login: ACTOR, type: "Bot" }, labels: [{ name: "ci-failure" }], ...options };
}

// This fake models gh's page flags, not the reporter's policy. An unknown
// request refuses; mutations affect only the fixture log and fixture state.
const GH = `#!/usr/bin/env node
import {readFileSync,appendFileSync,writeFileSync} from 'node:fs';
const args=process.argv.slice(2),f=JSON.parse(readFileSync(process.env.FIXTURE,'utf8'));
appendFileSync(process.env.CALLS,JSON.stringify(args)+'\\n');
const emit=v=>process.stdout.write(JSON.stringify(v)+'\\n');
const option=k=>args[args.indexOf(k)+1];
const pages=rows=>{const p=[];for(let i=0;i<rows.length;i+=100)p.push(rows.slice(i,i+100));if(!p.length)p.push([]);return p;};
const paged=(rows,key)=>{let p=pages(rows);if(!args.includes('--paginate'))p=p.slice(0,1);p=p.map(v=>key?{[key]:v,total_count:f.listCountOverride??rows.length}:v);emit(args.includes('--slurp')?p:p[0]);};
if(args[0]==='issue'){
 const persist=()=>writeFileSync(process.env.FIXTURE,JSON.stringify(f));
 if(args[1]==='comment'){const number=Number(args.at(-1));f.comments??={};f.comments[number]??=[];f.comments[number].push({id:'receipt-'+f.comments[number].length,body:option('--body'),lastEditedAt:null,user:{login:f.actor??'${ACTOR}',type:'Bot'}});if(f.afterComment){Object.assign(f,f.afterComment);delete f.afterComment;}persist();}
 if(args[1]==='close'){if(f.failCloseOnce){f.failCloseOnce=false;persist();process.stderr.write('fixture close refused\\n');process.exit(7);}f.issues.find(i=>i.number===Number(args.at(-1))).state='closed';persist();}
 emit({fixtureOnly:true});process.exit(0);
}
if(args[0]!=='api')throw Error('unexpected command');
const path=args.find((v,i)=>i>0&&!v.startsWith('-')&&v!=='--paginate'&&v!=='--slurp');
if(path==='graphql'){
 const query=option('-f')??'';
 if(query.includes('viewer'))emit({data:{viewer:{login:f.actor??'${ACTOR}'}}});
 else {const number=Number(args.find(v=>v.startsWith('number='))?.slice(7));const i=f.issues.find(v=>v.number===number);
  if(query.includes('comments(first:100')){const all=f.comments?.[number]??[];let pp=pages(all);if(!args.includes('--paginate'))pp=pp.slice(0,1);const result=pp.map((v,index)=>{let nodes=v.map((c,j)=>({id:String(c.id??(index*100+j+1)),body:c.body,lastEditedAt:c.lastEditedAt??null,author:{login:c.user.login}}));if(f.commentNodeShape==='object')nodes=Object.fromEntries(nodes.map((n,j)=>[String(j),n]));return {data:{repository:{issue:{comments:{totalCount:all.length,nodes,pageInfo:{hasNextPage:index+1<pages(all).length,endCursor:String(index+1)}}}}}};});emit(f.commentPageShape==='object'?{page:result[0]}:args.includes('--slurp')?result:result[0]);}
  else {const metadata=i?{body:i.body,title:i.title,lastEditedAt:(f.edited??[]).includes(number)?'2026-01-01T00:00:00Z':null,isPinned:(f.pinned??[]).includes(number),author:{login:i.user.login},timelineItems:{nodes:(f.renamed??[]).includes(number)?[{__typename:"RenamedTitleEvent"}]:[],pageInfo:{hasNextPage:false}}}:null;if(metadata&&query.includes('parent{number}'))metadata.parent=i.parent??null;if(metadata&&query.includes('blockedBy(first:1)'))metadata.blockedBy={totalCount:i.blockedBy?.length??0};if(metadata&&f.missingRelations){delete metadata.parent;delete metadata.blockedBy;}emit({data:{repository:{issue:metadata}}});}
 }
}else if(path.endsWith('/labels/ci-failure')){if(f.missingLabel){process.stderr.write('fixture missing declared label\\n');process.exit(8);}emit({name:'ci-failure'});}
else if(/\\/actions\\/runs\\/\\d+\\/(?:attempts\\/\\d+\\/)?jobs/.test(path)){
 const match=path.match(/runs\\/(\\d+)(?:\\/attempts\\/(\\d+))?\\/jobs/),id=Number(match[1]),attempt=match[2]===undefined?null:Number(match[2]);
 const source=attempt===null?f.runs[id]:(f.attempts?.[id]?.[attempt]??(f.runs[id]?.run_attempt===attempt?f.runs[id]:undefined));
 if(!source)throw Error('unknown fixture jobs attempt');
 const jobs=Array.isArray(f.jobs?.[id])?f.jobs[id]:f.jobs?.[id]?.[attempt??source.run_attempt];
 paged(jobs??[{id:1,name:'Engine suite',conclusion:source.conclusion==='failure'?'failure':'success'}],'jobs');
}
else if(/\\/actions\\/runs\\/\\d+\\/attempts\\/\\d+$/.test(path)){const match=path.match(/runs\\/(\\d+)\\/attempts\\/(\\d+)$/);const source=f.attempts?.[match[1]]?.[match[2]];if(!source)throw Error('unknown fixture attempt');emit(source);}
else if(/\\/actions\\/runs\\/\\d+$/.test(path)){const id=Number(path.match(/runs\\/(\\d+)$/)[1]);if(!f.runs[id])throw Error('unknown fixture run');emit(f.runs[id]);}
else if(path.includes('/actions/workflows/'))paged(f.currentRuns??[f.runs[f.event]],'workflow_runs');
else if(path.includes('/git/ref/heads/')){const calls=readFileSync(process.env.CALLS,'utf8').split('\\n').filter(l=>l.includes('/git/ref/heads/')).length;emit({object:{sha:f.changedHeadAfter&&calls>f.changedHeadAfter?'b'.repeat(40):(f.head??'${SHA}')}});}
else if(/\\/pulls\\/\\d+$/.test(path))emit(f.pull);
else if(path.includes('/commits/') && path.endsWith('/pulls?per_page=100')){
 const sha=path.split('/commits/')[1].split('/')[0];
 if(!Object.hasOwn(f.associations??{},sha))throw Error('unexpected commit association lookup');
 paged(f.associations[sha]);
}
else if(path.includes('/issues?')){if(f.issuePages!==undefined)emit(f.issuePages);else paged(f.issues);}
else if(/\\/issues\\/\\d+\\/comments/.test(path)){const number=Number(path.match(/issues\\/(\\d+)/)[1]);paged(f.comments?.[number]??[]);}
else if(/\\/issues\\/\\d+$/.test(path)){const number=Number(path.match(/issues\\/(\\d+)$/)[1]);emit(f.issues.find(v=>v.number===number));}
else throw Error('unexpected fixture path: '+path);
`;

function execute(fixture, step = STEP, options = {}) {
  const directory = createRepositoryLocalTemporaryDirectory("bridlewise-failure-reporter-");
  try {
    writeFileSync(join(directory, "gh"), GH); chmodSync(join(directory, "gh"), 0o700);
    writeFileSync(join(directory, "fixture.json"), JSON.stringify(fixture));
    writeFileSync(join(directory, "calls.jsonl"), "");
    const env = { PATH: `${directory}:${dirname(process.execPath)}:${options.inheritedPath ?? process.env.PATH ?? ""}`, FIXTURE: join(directory, "fixture.json"), CALLS: join(directory, "calls.jsonl"),
      GH_REPO: REPO, RUN_ID: String(fixture.event), RUN_ATTEMPT: String(fixture.deliveredAttempt ?? fixture.runs[fixture.event].run_attempt), GH_TOKEN: "fixture-only-no-network", TMPDIR: directory, RUNNER_TEMP: directory };
    if (options.tmpdir === null) delete env.TMPDIR;
    else if (options.tmpdir !== undefined) env.TMPDIR = options.tmpdir;
    if (options.runnerTemp === null) delete env.RUNNER_TEMP;
    else if (options.runnerTemp !== undefined) env.RUNNER_TEMP = options.runnerTemp;
    const result = spawnSync("bash", ["-c", step, "bash", ...(options.args ?? [])], { encoding: "utf8", cwd: directory, env });
    const calls = readFileSync(join(directory, "calls.jsonl"), "utf8").trim().split("\n").filter(Boolean).map(JSON.parse);
    return { ...result, calls, state: JSON.parse(readFileSync(join(directory, "fixture.json"), "utf8")), writes: calls.filter((args) => args[0] === "issue") };
  } finally { removeRepositoryLocalTemporaryDirectory(directory); }
}

const successFixture = (issues = [issue(1)]) => ({ event: 2, runs: { 1: run(1), 2: run(2, { conclusion: "success" }) }, issues });
const passed = (result) => assert.equal(result.status, 0, result.stderr || result.stdout);

test("the fixture binds its Node runtime while preserving the fake GitHub client", () => {
  const sandbox = createRepositoryLocalTemporaryDirectory("bridlewise-reporter-node-");
  try {
    writeFileSync(join(sandbox, "node"), "#!/bin/sh\nprintf 'unexpected inherited Node runtime\\n' >&2\nexit 111\n");
    chmodSync(join(sandbox, "node"), 0o700);
    const script = `node -p 'JSON.stringify({node:process.execPath})'\ngh api graphql -f 'query=query { viewer { login } }'`;
    const result = execute(successFixture(), script, { inheritedPath: `${sandbox}:${process.env.PATH ?? ""}` });
    passed(result);
    const [runtime, response] = result.stdout.trim().split("\n").map(JSON.parse);
    assert.equal(runtime.node, process.execPath);
    assert.equal(response.data.viewer.login, ACTOR);
    assert.deepEqual(result.calls, [["api", "graphql", "-f", "query=query { viewer { login } }"]]);
  } finally { removeRepositoryLocalTemporaryDirectory(sandbox); }
});

test("the reporter takes its temp root from the trusted step context", () => {
  const step = WORKFLOW.jobs.report.steps.find((entry) => entry.name === "Report failure or recovery");
  assert.equal(WORKFLOW.jobs.report.env.RUN_ATTEMPT, "${{ github.event.workflow_run.run_attempt }}");
  assert.equal(step.env.TMPDIR, "${{ runner.temp }}");
  assert.equal(WORKFLOW.jobs.report.env.TMPDIR, undefined, "runner context is unavailable at job.env");
});

test("invalid temporary roots refuse before the first authenticated API read", () => {
  const sandbox = createRepositoryLocalTemporaryDirectory("bridlewise-reporter-temp-");
  try {
    const root = join(sandbox, "root"); mkdirSync(root);
    const file = join(sandbox, "file"); writeFileSync(file, "synthetic fixture only");
    const link = join(sandbox, "link"); symlinkSync(root, link);
    const ancestor = join(sandbox, "ancestor"); symlinkSync(sandbox, ancestor);
    for (const [name, temp, runner = temp] of [
      ["omitted TMPDIR", null, root], ["omitted runner root", root, null],
      ["empty", ""], ["relative", "relative"], ["filesystem root", "/"], ["system temp", "/tmp"],
      ["parent segment", "/var/../tmp"], ["dot segment", `${root}/./`], ["repeated slash", `${sandbox}//root`],
      ["missing directory", join(sandbox, "missing")], ["ordinary file", file],
      ["leaf symbolic link", link], ["ancestor symbolic link", join(ancestor, "root")],
      ["a different intended root", root, sandbox],
    ]) {
      const result = execute(successFixture(), STEP, { tmpdir: temp, runnerTemp: runner });
      assert.notEqual(result.status, 0, name);
      assert.deepEqual(result.calls, [], `${name}: no API may precede validation`);
    }
    const withoutPreflight = STEP.slice(0, STEP.indexOf("# The runner supplies")) + STEP.slice(STEP.indexOf("# This legacy reporter"));
    assert.notEqual(withoutPreflight, STEP);
    const mutant = execute(successFixture(), withoutPreflight, { tmpdir: "relative", runnerTemp: "relative" });
    passed(mutant); assert.ok(mutant.calls.length > 0, "deleting the preflight causally breaks the pre-API refusal");
  } finally { removeRepositoryLocalTemporaryDirectory(sandbox); }
});

test("the published Bash fixture keeps large synthetic here-string spill files in its private root", () => {
  const facts = new URL("../../engine/src/process/process-facts.ts", import.meta.url);
  const probe = `
    import { closeSync, fstatSync } from "node:fs";
    import { openFileTargetsOf } from ${JSON.stringify(facts.href)};
    const before = openFileTargetsOf(process.pid);
    const links = fstatSync(0).nlink;
    closeSync(0);
    const after = new Set(openFileTargetsOf(process.pid));
    const closed = before.filter((target) => !after.has(target));
    console.log(JSON.stringify({ root: process.env.TMPDIR, runner: process.env.RUNNER_TEMP, closed, links }));
  `;
  const script = `payload="$(printf '%262144s' x)"\nnode --input-type=module -e "$1" <<< "$payload"`;
  const result = execute(successFixture(), script, { args: [probe] }); passed(result);
  const descriptor = JSON.parse(result.stdout);
  assert.equal(descriptor.root, descriptor.runner);
  assert.equal(descriptor.closed.length, 1, "closing stdin released exactly one file target");
  assert.ok(descriptor.closed[0].startsWith(`${descriptor.root}/sh-thd.`), descriptor.closed[0]);
  assert.equal(descriptor.links, 0, "the spill file was unlinked while stdin was open");
});

for (const [name, fixture, cause] of [
  ["zero issue slurp pages", { event: 2, runs: { 2: run(2) }, issues: [], issuePages: [] }, /invalid issue pages/u],
  ["object-valued issue slurp pages", { event: 2, runs: { 2: run(2) }, issues: [], issuePages: { page: [] } }, /invalid issue pages/u],
  ["object-valued comment nodes", { ...successFixture(), commentNodeShape: "object", comments: { 1: [{ user: { login: ACTOR }, body: `Another failure was recorded: https://github.com/${REPO}/actions/runs/1` }] } }, /invalid comment metadata/u],
  ["object-valued comment slurp pages", { ...successFixture(), commentPageShape: "object" }, /invalid comment metadata/u],
]) test(`malformed ${name} refuse without any issue writes`, () => {
  const result = execute(fixture);
  assert.notEqual(result.status, 0); assert.match(result.stderr, cause); assert.deepEqual(result.writes, []);
});

test("the issue page shape check causally prevents an invented empty collection", () => {
  const mutant = STEP.replace('if type == "array" and length > 0 and all(.[]; type == "array")', 'if all(.[]; type == "array")');
  assert.notEqual(mutant, STEP);
  const fixture = { event: 2, runs: { 2: run(2) }, issues: [], issuePages: [] };
  const result = execute(fixture, mutant); passed(result);
  assert.equal(result.writes.filter((args) => args[1] === "create").length, 1);
});

test("comment node array validation causally prevents object-value flattening", () => {
  const mutant = STEP.replace(' and (.data.repository.issue.comments.nodes | type) == "array"', "");
  assert.notEqual(mutant, STEP);
  const fixture = successFixture(); fixture.commentNodeShape = "object";
  fixture.comments = { 1: [{ user: { login: ACTOR }, body: `Another failure was recorded: https://github.com/${REPO}/actions/runs/1` }] };
  const result = execute(fixture, mutant); passed(result);
  assert.equal(result.writes.filter((args) => args[1] === "close").length, 1);
});

test("relationship ownership is observed through the existing metadata read", () => {
  const fixture = successFixture([issue(1, run(1), { parent: { number: 9 } })]);
  const result = execute(fixture); passed(result); assert.deepEqual(result.writes, []);
  const mutant = STEP.replace(' and ($i | has("parent")) and $i.parent == null and $i.blockedBy.totalCount == 0', "");
  assert.notEqual(mutant, STEP);
  const unguarded = execute(fixture, mutant); passed(unguarded);
  assert.equal(unguarded.writes.filter((args) => args[1] === "close").length, 1);
});

test("actual data-only reporter finds and recovers every owned incident beyond issue page one", () => {
  const issues = Array.from({ length: 101 }, (_, index) => issue(index + 1, run(1), { user: { login: "person", type: "User" } }));
  issues.push(issue(102), issue(103));
  const result = execute(successFixture(issues)); passed(result);
  assert.deepEqual(result.writes.filter((a) => a[1] === "close").map((a) => Number(a.at(-1))), [102, 103], result.stderr);
  assert.equal(result.writes.filter((a) => a[1] === "comment").length, 2);
  assert.equal(result.calls.some((a) => a[0] === "issue" && a[1] === "list"), false);
});

test("removing issue pagination causally loses the page-two recovery", () => {
  const issues = Array.from({ length: 100 }, (_, index) => issue(index + 1, run(1), { user: { login: "person", type: "User" } }));
  issues.push(issue(101));
  const mutant = STEP.replace('gh api --paginate --slurp -- "$base/issues?', 'gh api --slurp -- "$base/issues?');
  assert.notEqual(mutant, STEP);
  const result = execute(successFixture(issues), mutant); passed(result);
  assert.deepEqual(result.writes, []);
});

test("failed jobs include page two in the actual emitted issue body", () => {
  const jobs = Array.from({ length: 101 }, (_, index) => ({ id: index + 1, name: `job-${index + 1}`, conclusion: index === 100 ? "failure" : "success" }));
  const result = execute({ event: 2, runs: { 2: run(2) }, issues: [], jobs: { 2: jobs } }); passed(result);
  const create = result.writes.find((a) => a[1] === "create");
  assert.ok(create); assert.match(create[create.indexOf("--body") + 1], /- Failed jobs: job-101/u);
});

test("a legacy first-page job summary stays open when full historical reconstruction differs", () => {
  const fixture = successFixture([issue(1, run(1), { body: body(run(1), "job-1") })]);
  fixture.jobs = { 1: Array.from({ length: 101 }, (_, index) => ({ id: index + 1, name: `job-${index + 1}`,
    conclusion: index === 0 || index === 100 ? "failure" : "success" })) };
  const result = execute(fixture); passed(result);
  assert.deepEqual(result.writes, []);
  assert.equal(result.state.issues[0].state, "open");
  assert.ok(result.calls.some((args) => args.includes("--paginate") && args.some((value) => value.includes("/attempts/1/jobs?"))));
  const withoutExactBody = STEP.replace('[[ "$body" == "$expected" ]]', "true");
  assert.notEqual(withoutExactBody, STEP);
  const mutant = execute(fixture, withoutExactBody); passed(mutant);
  assert.equal(mutant.writes.filter((args) => args[1] === "close").length, 1);
});

test("a missing declared label refuses before any issue or label write", () => {
  const fixture = { event: 2, runs: { 2: run(2) }, issues: [], missingLabel: true };
  const result = execute(fixture);
  assert.notEqual(result.status, 0); assert.match(result.stderr, /missing declared label/u);
  assert.deepEqual(result.writes, []);
  assert.equal(result.calls.some((args) => args[0] === "label"), false);
});

test("a malformed issue id refuses before gh can interpret a typed field as a local file", () => {
  const fixture = successFixture([issue("@fixture-never-open")]);
  const result = execute(fixture);
  assert.notEqual(result.status, 0); assert.match(result.stderr, /invalid GitHub issue number/u);
  assert.deepEqual(result.writes, []);
  assert.equal(result.calls.some((args) => args.some((value) => value.startsWith("number=@"))), false);
});

for (const [name, change] of [
  ["human authorship", (f) => { f.issues[0].user = { login: "person", type: "User" }; }],
  ["an incident with another triage label", (f) => { f.issues[0].labels.push({ name: "bug" }); }],
  ["an assigned incident", (f) => { f.issues[0].assignees = [{ login: "person" }]; }],
  ["a milestone-owned incident", (f) => { f.issues[0].milestone = { number: 1 }; }],
  ["a typed incident", (f) => { f.issues[0].type = { name: "Bug" }; }],
  ["a pinned incident", (f) => { f.pinned = [1]; }],
  ["a parented incident", (f) => { f.issues[0].parent = { number: 9 }; }],
  ["a dependency-triaged incident", (f) => { f.issues[0].blockedBy = [{ number: 9 }]; }],
  ["missing relationship metadata", (f) => { f.missingRelations = true; }],
  ["a different installation bot", (f) => { f.issues[0].user.login = "other-installation[bot]"; }],
  ["edited body with restored canonical text", (f) => { f.edited = [1]; }],
  ["changed body", (f) => { f.issues[0].body += "\nHuman follow-up"; }],
  ["changed title", (f) => { f.issues[0].title += " follow-up"; }],
  ["a renamed title restored to canonical text", (f) => { f.renamed = [1]; }],
  ["same workflow name with another workflow id", (f) => { f.runs[1].workflow_id = 8; }],
  ["a fork's identically named branch", (f) => { f.runs[1].head_repository.full_name = "outsider/fork"; }],
  ["forged recorded commit", (f) => { f.issues[0].body = f.issues[0].body.replace(SHA, "b".repeat(40)); }],
  ["a projector region appended to an adopted issue", (f) => { f.issues[0].body += "\n<!-- harness:item:ISSUE-1 -->"; }],
  ["a newer pending attempt", (f) => { f.currentRuns = [f.runs[2], run(3, { status: "in_progress", conclusion: null })]; }],
  ["success behind main's actual head", (f) => { f.head = "b".repeat(40); }],
  ["head advancing before recovery", (f) => { f.changedHeadAfter = 1; }],
]) test(`recovery holds ${name}`, () => { const fixture = successFixture(); change(fixture); const result = execute(fixture); passed(result); assert.deepEqual(result.writes, []); });

test("a human comment beyond comment page one holds recovery", () => {
  const fixture = successFixture();
  fixture.comments = { 1: Array.from({ length: 100 }, () => ({ user: { login: ACTOR, type: "Bot" }, body: `Another failure was recorded: https://github.com/${REPO}/actions/runs/1` })) };
  fixture.comments[1].push({ user: { login: "person", type: "User" }, body: "The bug remains" });
  const result = execute(fixture); passed(result); assert.deepEqual(result.writes, []);
});

test("a truncated run list refuses without writing", () => {
  const fixture = successFixture(); fixture.listCountOverride = 2;
  const result = execute(fixture); assert.notEqual(result.status, 0); assert.match(result.stderr, /incomplete or changing API list/u); assert.deepEqual(result.writes, []);
});

test("the documented filtered-run search ceiling is a refusal, even if its count looks complete", () => {
  const fixture = { event: 1000, runs: { 1000: run(1000, { conclusion: "success" }) }, issues: [issue(12)],
    currentRuns: Array.from({ length: 1000 }, (_, index) => run(index + 1, { conclusion: "success" })) };
  const result = execute(fixture);
  assert.notEqual(result.status, 0); assert.match(result.stderr, /search ceiling/u); assert.deepEqual(result.writes, []);
});

test("current-head pull-request success recovers the matching PR scope", () => {
  const before = run(1, { event: "pull_request", head_branch: "topic", pull_requests: [{ number: 42 }] });
  const after = run(2, { ...before, id: 2, run_number: 2, conclusion: "success", html_url: `https://github.com/${REPO}/actions/runs/2` });
  const fixture = { event: 2, runs: { 1: before, 2: after }, issues: [issue(1, before)], pull: { number: 42, state: "open", base: { repo: { full_name: REPO } }, head: { sha: SHA, ref: "topic", repo: { full_name: REPO } } } };
  const result = execute(fixture); passed(result); assert.equal(result.writes.filter((a) => a[1] === "close").length, 1);
});

test("a successful rerun of the same run id recovers the original failed attempt", () => {
  const failed = run(1);
  const recovered = run(1, { run_attempt: 2, conclusion: "success" });
  const fixture = { event: 1, runs: { 1: recovered }, attempts: { 1: { 1: failed } }, issues: [issue(1, failed)] };
  const result = execute(fixture); passed(result);
  assert.equal(result.writes.filter((a) => a[1] === "close").length, 1);
  assert.ok(result.calls.some((a) => a.includes(`repos/${REPO}/actions/runs/1/attempts/1`)));
  assert.ok(result.calls.some((a) => a.some((v) => v.includes("/attempts/1/jobs?"))));
  const withoutHistory = STEP.replace("range($count;0;-1)", "$count");
  assert.notEqual(withoutHistory, STEP);
  const mutant = execute(fixture, withoutHistory); passed(mutant); assert.deepEqual(mutant.writes, []);
});

test("recovery resumes after its comment succeeded and closing failed", () => {
  const fixture = successFixture(); fixture.failCloseOnce = true;
  const interrupted = execute(fixture);
  assert.notEqual(interrupted.status, 0);
  assert.equal(interrupted.state.issues[0].state, "open");
  assert.match(interrupted.state.comments[1][0].body, /^Recovered by /u);
  const resumed = execute(interrupted.state); passed(resumed);
  assert.equal(resumed.state.issues[0].state, "closed");
  assert.equal(resumed.writes.filter((a) => a[1] === "close").length, 1);
  assert.equal(resumed.writes.filter((a) => a[1] === "comment").length, 0);
});

test("an edited bot comment holds recovery even after canonical text was restored", () => {
  const fixture = successFixture();
  fixture.comments = { 1: [{ id: "edited", user: { login: ACTOR, type: "Bot" },
    body: `Another failure was recorded: https://github.com/${REPO}/actions/runs/1`, lastEditedAt: "2026-01-01T00:00:00Z" }] };
  const result = execute(fixture); passed(result); assert.deepEqual(result.writes, []);
  const withoutEditProof = STEP.replace(".author.login == $actor and .lastEditedAt == null", ".author.login == $actor");
  assert.notEqual(withoutEditProof, STEP);
  const mutant = execute(fixture, withoutEditProof); passed(mutant);
  assert.equal(mutant.writes.filter((a) => a[1] === "close").length, 1);
});

test("a forged recovery receipt cannot acquire reporter ownership", () => {
  const fixture = successFixture();
  fixture.comments = { 1: [{ user: { login: ACTOR, type: "Bot" },
    body: `Recovered by https://github.com/${REPO}/actions/runs/1 at ${SHA}.` }] };
  const result = execute(fixture); passed(result); assert.deepEqual(result.writes, []);
});

test("failure creation also holds when the branch head advances during its reads", () => {
  const fixture = { event: 2, runs: { 2: run(2) }, issues: [], changedHeadAfter: 1 };
  const result = execute(fixture); passed(result); assert.deepEqual(result.writes, []);
});

for (const [name, afterComment] of [
  ["the branch advancing", { head: "b".repeat(40) }],
  ["a human editing the issue", { edited: [1] }],
  ["a parent relationship appearing", { issues: [issue(1, run(1), { parent: { number: 9 } })] }],
  ["a blocking dependency appearing", { issues: [issue(1, run(1), { blockedBy: [{ number: 9 }] })] }],
  ["a newer pending attempt", { currentRuns: [run(2, { conclusion: "success" }), run(3, { status: "in_progress", conclusion: null })] }],
]) test(`a recovery comment followed by ${name} holds the close`, () => {
  const fixture = successFixture(); fixture.afterComment = afterComment;
  const result = execute(fixture); passed(result);
  assert.equal(result.writes.filter((a) => a[1] === "comment").length, 1);
  assert.equal(result.writes.filter((a) => a[1] === "close").length, 0);
  assert.equal(result.state.issues[0].state, "open");
});

function prDetails({ number = 42, state = "open", sha = SHA, headRepo = REPO, ref = "topic" } = {}) {
  return { number, state, base: { repo: { full_name: REPO } }, head: { sha, ref, repo: { full_name: headRepo } } };
}

function prRun(id, options = {}) {
  return run(id, { event: "pull_request", head_branch: "topic", ...options });
}

test("late failures for merged PRs with omitted pull_requests never create a branch incident", () => {
  for (const [number, sha] of [[869, "167865142"], [949, "23d0396f"]]) {
    const pull = prDetails({ number, state: "closed", sha: sha.padEnd(40, "0") });
    const source = prRun(1, { head_sha: pull.head.sha });
    const result = execute({ event: 1, runs: { 1: source }, pull, associations: { [source.head_sha]: [pull] }, issues: [] });
    passed(result);
    assert.deepEqual(result.writes, []);
    assert.ok(result.calls.some((args) => args.includes(`repos/${REPO}/commits/${source.head_sha}/pulls?per_page=100`)));
    assert.equal(result.calls.some((args) => args.some((arg) => arg.includes("/issues?"))), false);
  }
});

test("missing and ambiguous commit associations preserve the run without inventing a branch incident", () => {
  for (const associations of [[], [prDetails(), prDetails({ number: 43 })], [prDetails({ headRepo: "other/fork" })]]) {
    const result = execute({ event: 1, runs: { 1: prRun(1) }, associations: { [SHA]: associations }, issues: [] });
    passed(result); assert.deepEqual(result.writes, []);
  }
});

test("a uniquely associated fork PR reports and recovers across commits through its own head repository", () => {
  const headRepo = "contributor/fork";
  const previous = "b".repeat(40);
  const failed = prRun(1, { head_sha: previous, head_repository: { full_name: headRepo } });
  const fixed = prRun(2, { conclusion: "success", head_repository: { full_name: headRepo } });
  const pull = prDetails({ headRepo });
  const original = execute({ event: 1, runs: { 1: failed }, issues: [], pull: prDetails({ headRepo, sha: previous }),
    associations: { [previous]: [prDetails({ headRepo, sha: previous })] } });
  passed(original);
  const [create] = original.writes;
  assert.equal(create[1], "create"); assert.equal(create[create.indexOf("--title") + 1], "Workflow failure: CI on PR #42");
  const created = issue(12, { ...failed, pull_requests: [{ number: 42 }] }, { body: create[create.indexOf("--body") + 1] });
  const recovered = execute({ event: 2, runs: { 1: failed, 2: fixed }, issues: [created], pull,
    associations: { [previous]: [pull], [SHA]: [pull] } });
  passed(recovered); assert.deepEqual(recovered.writes.map((call) => call[1]), ["comment", "close"]);
});

test("a recurring main failure with 439 open labeled issues reuses its oldest verified incident", () => {
  const incidents = [1029, 841, 665, 386, 144];
  const unrelated = Array.from({ length: 434 }, (_, i) => issue(2000 + i, run(1), { title: "Other report" }));
  const result = execute({ event: 2, runs: { 1: run(1), 2: run(2) }, issues: [...unrelated, ...incidents.map((n) => issue(n))] });
  passed(result); assert.equal(result.writes.length, 1);
  assert.equal(result.writes[0][1], "comment"); assert.equal(result.writes[0].at(-1), "144");
  assert.equal(result.calls.some((call) => call.some((arg) => arg.includes("/issues/1029"))), false);
});

test("a visual-only Pages success leaves a failed site build incident open until the same PR's site build succeeds", () => {
  const pages = parseDocument(readFileSync(join(ROOT, ".github/workflows/pages.yml"), "utf8")).toJS();
  const pull = prDetails();
  const failed = prRun(1, { name: pages.name, pull_requests: [{ number: pull.number }] });
  const fixed = prRun(2, { name: pages.name, run_attempt: 2, conclusion: "success", pull_requests: [{ number: pull.number }] });
  const build = (conclusion) => ({ id: 10, name: pages.jobs.build.name, status: "completed", conclusion });
  const visual = { id: 11, name: pages.jobs.visual.name, status: "completed", conclusion: "success" };
  const first = execute({ event: 1, runs: { 1: failed }, issues: [], pull, jobs: { 1: [build("failure")] } });
  passed(first); assert.equal(first.writes[0][1], "create");
  const incident = issue(5, failed, { body: first.writes[0][first.writes[0].indexOf("--body") + 1] });
  for (const [buildConclusion, writes] of [["skipped", []], ["success", ["comment", "close"]]]) {
    const result = execute({ event: 2, runs: { 1: failed, 2: fixed },
      attempts: { 2: { 1: { ...fixed, run_attempt: 1 } } }, pull, issues: [incident],
      jobs: { 1: [build("failure")], 2: { 2: [build(buildConclusion), visual] } } });
    passed(result); assert.deepEqual(result.writes.map((call) => call[1]), writes);
    assert.ok(result.calls.some((call) => call.includes(`repos/${REPO}/actions/runs/2/attempts/2/jobs?per_page=100`)));
  }
});

test("a newer unresolved PR run on the same commit holds recovery while a distinct known PR does not", () => {
  const pull = prDetails();
  const failure = prRun(1, { pull_requests: [{ number: 42 }] });
  const success = prRun(2, { pull_requests: [{ number: 42 }], conclusion: "success" });
  for (const [associations, expected] of [[[], []], [[{ number: 42 }, { number: 43 }], []], [[{ number: 43 }], ["comment", "close"]]]) {
    const newer = prRun(3, { pull_requests: associations, conclusion: null, status: "in_progress" });
    const result = execute({ event: 2, runs: { 1: failure, 2: success }, issues: [issue(22, failure)], pull,
      associations: { [SHA]: [pull, prDetails({ number: 43 })] }, currentRuns: [success, newer] });
    passed(result); assert.deepEqual(result.writes.map((call) => call[1]), expected);
  }
});

test("a renamed workflow still owns its original incident through its numeric workflow ID", () => {
  const result = execute({ ...successFixture(), runs: { 1: run(1), 2: run(2, { name: "Renamed CI", conclusion: "success" }) } });
  passed(result); assert.deepEqual(result.writes.map((args) => args[1]), ["comment", "close"]);
});

test("repeated delivery of an incident's original or already-commented failure makes no additional write", () => {
  const failed = run(2);
  const original = execute({ event: 2, runs: { 2: failed }, issues: [issue(12, failed)] });
  passed(original); assert.deepEqual(original.writes, []);
  const comments = { 12: [{ user: { login: ACTOR }, body: `Another failure was recorded: ${failed.html_url}` }] };
  const repeated = execute({ event: 2, runs: { 1: run(1), 2: failed }, issues: [issue(12)], comments });
  passed(repeated); assert.deepEqual(repeated.writes, []);
});

test("a notification from an earlier run attempt cannot reconcile its successor", () => {
  const result = execute({ ...successFixture(), deliveredAttempt: 1,
    runs: { 1: run(1), 2: run(2, { run_attempt: 2, conclusion: "success" }) } });
  passed(result); assert.deepEqual(result.writes, []);
  assert.equal(result.calls.length, 1);
});

test("a long receipt history is verified through standard input and each retained run stays individually attributable", () => {
  const fixture = successFixture();
  const comments = [];
  for (const id of [10, 11, 12]) {
    fixture.runs[id] = run(id, { unrelatedApiMetadata: "x".repeat(150000) });
    comments.push({ user: { login: ACTOR }, body: `Another failure was recorded: ${fixture.runs[id].html_url}` });
  }
  fixture.comments = { 1: comments };
  const result = execute(fixture);
  passed(result); assert.deepEqual(result.writes.map((call) => call[1]), ["comment", "close"]);
});

test("a routine successful main run with no matching open incident skips provenance and job history reads", () => {
  const result = execute(successFixture([]));
  passed(result); assert.deepEqual(result.writes, []);
  assert.equal(result.calls.some((call) => call.includes("graphql") || call.some((arg) => arg.includes("/actions/workflows/") || arg.includes("/jobs?"))), false);
});
