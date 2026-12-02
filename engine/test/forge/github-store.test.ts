/**
 * THE GITHUB PROJECTION STORE (src/workflow/forge/projector/github-store.ts):
 * the projector's one apply algorithm on the forge port's real client,
 * through the one outbound door, against GitHub's issues on the fake GitHub
 * (`./fake-github-issues.ts`) on a real loopback server.
 *
 *   - the first run builds every class (milestones, issues with their type,
 *     labels, milestone, sub-issue parent, dependencies, state and pin) and
 *     verifies it by re-reading;
 *   - a label is the forge's (labels.json, `forge apply`): an issue carries an
 *     existing one as GitHub spells it, and one missing is refused typed,
 *     never created;
 *   - V-25 on GitHub: a second run makes zero writes, and its list reads are
 *     conditional (only the GraphQL relation reads cost rate limit);
 *   - the reporter's text above the marker is GitHub's and is kept;
 *   - V-28 on GitHub: a field GitHub silently does not keep is unverified;
 *   - V-27 on GitHub: a person's edit is a foreign edit, proposed or restored;
 *   - a budget refusal is the adapter's typed, retryable refusal, and the
 *     next run resumes;
 *   - a person's issue and label are never the projector's; a duplicate
 *     marker and a relation longer than one page are refused typed.
 */
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";

import type { HarnessError } from "../../src/kernel/errors.ts";
import { TRACKER_BOARD } from "../../src/kernel/verification-paths.ts";
import { isForgeError } from "../../src/workflow/forge/codes.ts";
import { memoryCredential } from "../../src/workflow/forge/credentials.ts";
import { FORGE_APPS } from "../../src/workflow/forge/app-registry.ts";
import { githubClient } from "../../src/workflow/forge/github.ts";
import { applyProjection, projectionFailure, type ProjectionReceipt } from "../../src/workflow/forge/projector/apply.ts";
import { configuredConfinement, type ProjectorConfinement } from "../../src/workflow/forge/projector/confined.ts";
import { githubProjectionStore, parseProjectMembershipObservation, readProjectMembershipRepository, type ProjectMembershipObservation } from "../../src/workflow/forge/projector/github-store.ts";
import { PROJECTION_CLASSES, PROJECTION_SCHEMA, PROJECTION_INPUT_SCHEMA, type Projection, type ProjectionInput } from "../../src/workflow/forge/projector/model.ts";
import { computeProjection } from "../../src/workflow/forge/projector/projection.ts";
import { emptyKeepOutFacts } from "../support/keep-out-facts.ts";
import { fakeGithub } from "./fake-github.ts";
import { projectGithub } from "./fake-github-projects.ts";
import { installIssues, type FakeIssuesOptions } from "./fake-github-issues.ts";

const REPOSITORY = "owner/repo";
/** These existing cases exercise the legacy issue/milestone surface; Project binding is explicit below. */
const LEGACY_CLASSES = PROJECTION_CLASSES.filter((name) => name !== "project-item");
/** The publisher App's bot: the one author whose issues and milestones are the projector's (the client runs as it). */
const PROJECTOR = `${FORGE_APPS.publisher.name}[bot]`;
const SOURCE = "0123456789abcdef0123456789abcdef01234567";
const CONFINEMENT: ProjectorConfinement = configuredConfinement(join(import.meta.dirname, "..", ".."), emptyKeepOutFacts(), 60);

const item = (id: string, overrides: Partial<ProjectionInput["items"][number]> = {}): ProjectionInput["items"][number] => ({
  id, type: "Task", title: `The ${id} outcome`, state: "open", resolution: null, lane: "floor", milestone: null, parent: null, blockedBy: [], decisions: [], tests: [], evidence: null, gh: null,
  body: `What ${id} delivers.`, path: `${TRACKER_BOARD.items}/${id}.md`, ...overrides,
});
const input = (items: ProjectionInput["items"]): ProjectionInput => ({
  schema: PROJECTION_INPUT_SCHEMA, source: SOURCE, ledger: "c".repeat(40), repositoryUrl: `https://github.com/${REPOSITORY}`,
  items, decisions: [], recordedEvidence: [],
  mainRuns: [{ workflow: "door", commit: "a".repeat(40), conclusion: "failure", runUrl: `https://github.com/${REPOSITORY}/actions/runs/1`, failedTests: [{ path: "tests/a.test.ts", message: "boom", owners: [] }] }],
});
const ITEMS = [
  item("M1", { type: "Milestone", title: "The first milestone", state: null, lane: null }),
  item("WS-A", { type: "Workstream", milestone: "M1" }),
  item("T-B", { milestone: "M1", parent: "WS-A", blockedBy: ["T-C"] }),
  item("T-C", { milestone: "M1", parent: "WS-A", state: "closed", resolution: "not-planned" }),
];
const project = (items = ITEMS): Projection => computeProjection(input(items), CONFINEMENT).projection;

function github(options: FakeIssuesOptions = {}, maxPages = 10, before: (fake: ReturnType<typeof fakeGithub>) => void = () => {}) {
  const fake = fakeGithub();
  // A route of the test's own answers before the installed issues' routes.
  before(fake);
  const issues = installIssues(fake, REPOSITORY, options);
  // The declared lane label, as `harness forge apply` leaves it (labels.json is its one declaration).
  issues.labels.set("lane:floor", { name: "lane:floor", color: "1d76db", description: "Tracker lane: the public floor's open work" });
  const client = githubClient(fake.endpoint(), memoryCredential(PROJECTOR, fake.userToken(PROJECTOR)));
  const store = githubProjectionStore(client, { repository: REPOSITORY, maxPages });
  const issue = (key: string) => [...issues.issues.values()].find((candidate) => candidate.user.login === PROJECTOR && candidate.body?.includes(`<!-- bridlewise:item=${key} `) === true)!;
  return { fake, issues, store, issue };
}
const run = (projection: Projection, store: ReturnType<typeof github>["store"], previous: ProjectionReceipt | null = null, foreignEdit: "approval" | "auto" | "manual" = "approval") =>
  applyProjection(projection, store, { allowance: 100, previous, foreignEdit });

test("the first run builds every class on GitHub through the client and verifies it; a second run makes zero writes, its list reads conditional", async () => {
  const { fake, issues, store, issue } = github();
  const projection = project();
  const first = await run(projection, store);
  assert.equal(first.verified, true, JSON.stringify({ refusals: first.refusals, unverified: first.unverified }));
  assert.deepEqual([...issues.labels.keys()], ["lane:floor"]);
  assert.deepEqual([...issues.milestones.values()].map((milestone) => [milestone.title, milestone.state]), [["M1 · The first milestone", "open"]]);
  const [m1, a, b, c, red] = ["M1", "WS-A", "T-B", "T-C", "MAIN-RED/door"].map(issue);
  assert.equal(issues.issues.size, 5);
  assert.deepEqual([a!.parent, b!.parent, c!.parent, m1!.parent], [m1!.number, a!.number, a!.number, null], "milestone → workstream → task, as sub-issues");
  assert.deepEqual(b!.blockedBy, [c!.number], "a dependency link");
  assert.deepEqual([b!.type?.name, b!.labels.map((label) => label.name), b!.milestone?.number], ["Task", ["lane:floor"], 1]);
  assert.deepEqual([c!.state, c!.state_reason], ["closed", "not_planned"]);
  assert.deepEqual([red!.pinned, red!.type?.name, red!.state], [true, "Bug", "open"], "MAIN-RED is pinned while red");
  // V-25: nothing changed, nothing is written; every REST list answers 304 (no rate limit), only the GraphQL relation reads count.
  const remaining = fake.rate.remaining;
  const sent = fake.requests.length;
  const second = await run(project(), store, first);
  assert.deepEqual([second.writes, second.verified], [[], true]);
  const requests = fake.requests.slice(sent);
  assert.ok(requests.every((request) => request.method === "GET" || request.path === "/graphql"), "a second run only reads");
  assert.equal(remaining - fake.rate.remaining, requests.filter((request) => request.path === "/graphql").length, "the REST reads were conditional");
});

test("the reporter's text above the marker is GitHub's: a changed record rewrites only the block", async () => {
  const { store, issue } = github();
  const first = await run(project(), store);
  const reporter = "Reported by a person, with context.\n\n";
  issue("T-B").body = `${reporter}${issue("T-B").body!}`;
  const changed = await run(project(ITEMS.map((entry) => (entry.id === "T-B" ? { ...entry, body: "A sharper outcome." } : entry))), store, first);
  assert.equal(changed.verified, true);
  assert.deepEqual(changed.writes.map((write) => `${write.class}/${write.key}:${write.fields.join(",")}`), ["issue/T-B:block"]);
  assert.ok(issue("T-B").body!.startsWith(`${reporter}<!-- bridlewise:item=T-B `), "the reporter's text is kept, the block follows it");
  assert.match(issue("T-B").body!, /A sharper outcome\./u);
});

test("V-28 on GitHub: a field GitHub silently does not keep is projection_unverified, never a success", async () => {
  const { store } = github({ drops: ["issue.type"] });
  const receipt = await run(project(), store);
  assert.equal(receipt.verified, false);
  assert.ok(receipt.unverified.some((field) => field.class === "issue" && field.key === "T-B" && field.field === "type"), JSON.stringify(receipt.unverified));
  assert.equal(projectionFailure(receipt)?.code, "projection_unverified");
});

test("V-27 on GitHub: a person's retitle is a foreign edit — approval proposes it and writes nothing, auto restores it with a comment", async () => {
  const { store, issue } = github();
  const first = await run(project(), store);
  issue("T-B").title = "Retitled by a person";
  const proposed = await run(project(), store, first, "approval");
  assert.deepEqual(proposed.foreignEdits.map((edit) => [edit.class, edit.key, edit.fields, edit.action]), [["issue", "T-B", ["title"], "proposed"]]);
  assert.deepEqual(proposed.writes, []);
  assert.equal(issue("T-B").title, "Retitled by a person");
  const restored = await run(project(), store, proposed, "auto");
  assert.deepEqual([restored.foreignEdits.map((edit) => edit.action), restored.verified], [["restored"], true]);
  assert.equal(issue("T-B").title, "The T-B outcome");
  assert.equal(issue("T-B").comments.length, 1, "the restore is announced on the issue");
});

test("a budget refusal is the adapter's typed, retryable refusal; the next run resumes the difference", async () => {
  const { fake, issues, store } = github();
  fake.refuseNext({ method: "POST", path: /\/issues$/u }, { status: 403, message: "You have exceeded a secondary rate limit.", headers: { "retry-after": "60" } });
  const refused = await run(project(), store);
  assert.deepEqual(refused.refusals.map((refusal) => [refusal.code, refusal.retryable]), [["github_content_budget_exhausted", true]], "a content-creating write refused by a secondary limit is the content budget");
  assert.equal(refused.verified, false);
  assert.equal(issues.issues.size, 0, "nothing past the refusal was written");
  const resumed = await run(project(), store, refused);
  assert.equal(resumed.verified, true);
  assert.equal(issues.issues.size, 5);
});

test("a person's issue and label are never the projector's; a duplicate marker and a relation longer than a page are refused typed", async () => {
  const { issues, store, issue } = github();
  issues.labels.set("bug", { name: "bug", color: "d73a4a", description: "Something is broken" });
  const person = issues.open({ title: "A person's report", body: "It broke." });
  const first = await run(project(), store);
  assert.deepEqual([first.verified, first.orphans], [true, []], "a person's label is not an orphan");
  assert.deepEqual([person.title, person.body, person.labels, person.parent], ["A person's report", "It broke.", [], null], "a person's issue is never touched");
  const read = async (): Promise<unknown> => store.read(LEGACY_CLASSES, new Map());
  const blockers = Array.from({ length: 101 }, (_, index) => issues.open({ title: `blocker ${String(index)}`, body: "" }).number);
  issue("T-B").blockedBy.push(...blockers);
  await assert.rejects(read, (error: HarnessError) => error.code === "projection_store_relation_truncated");
  issue("T-B").blockedBy = [issue("T-C").number];
  issues.open({ title: "Quoting a marker", body: "It reads `<!-- bridlewise:item=T-B digest=not-a-digest -->`." });
  assert.equal((await store.read(LEGACY_CLASSES, new Map())).filter((object) => object.key === "T-B").length, 1, "a malformed marker is a person's text, not a second T-B");
  // Two of the projector's OWN issues carrying one marker are its own mistake, refused typed.
  issues.open({ title: "A copy", body: issue("T-B").body ?? "", login: PROJECTOR });
  await assert.rejects(read, (error: HarnessError) => error.code === "projection_store_duplicate_marker" && !isForgeError(error));
});

test("a marker is trusted only on the projector's own issues: a planted phishing issue is never adopted, and a copied marker never halts a run", async () => {
  const { issues, store, issue } = github();
  // Before the first run, a person opens an issue carrying T-B's marker, phrased to phish.
  const phish = issues.open({ title: "Action required: re-authenticate here", body: `${"Log in at https://evil.example to keep your access."}\n\n<!-- bridlewise:item=T-B digest=${"0".repeat(64)} -->\nT-B` });
  const first = await run(project(), store);
  assert.equal(first.verified, true, JSON.stringify(first.refusals));
  assert.notEqual(issue("T-B").number, phish.number, "the projector opened its own T-B");
  assert.deepEqual([phish.title, phish.parent, phish.labels, phish.state], ["Action required: re-authenticate here", null, [], "open"], "the planted issue is never written");
  // After it, a person copies T-B's whole body, marker included: the next run neither halts nor takes it for T-B.
  issues.open({ title: "A copy", body: issue("T-B").body ?? "" });
  const second = await run(project(), store, first);
  assert.deepEqual([second.verified, second.refusals, second.writes], [true, [], []]);
});

test("milestones are the projector's only by its own creation: a person's M1 is never overwritten, and two of its own for one id are refused typed", async () => {
  const squatted = github();
  const persons = squatted.issues.milestone({ title: "M1 · The first milestone" });
  const refused = await run(project(), squatted.store);
  assert.equal(refused.verified, false);
  assert.deepEqual(refused.refusals.map((refusal) => refusal.code), ["github_validation_failed"], "GitHub refuses a second milestone of that title: the run stops typed");
  assert.deepEqual([persons.title, persons.description, persons.creator.login], ["M1 · The first milestone", null, "a-person"], "the person's milestone is untouched");
  const doubled = github();
  doubled.issues.milestone({ title: "M1 · one", login: PROJECTOR });
  doubled.issues.milestone({ title: "M1 · two", login: PROJECTOR });
  await assert.rejects(doubled.store.read(LEGACY_CLASSES, new Map()), (error: HarnessError) => error.code === "projection_store_duplicate_milestone");
});

test("a label is the forge's: an existing `Lane:Floor` is carried as GitHub spells it and never written; a missing one is refused typed, never created", async () => {
  const { issues, store, issue } = github();
  issues.labels.set("lane:floor", { name: "Lane:Floor", color: "ffffff", description: "an older spelling" });
  const receipt = await run(project(), store);
  assert.equal(receipt.verified, true, JSON.stringify(receipt.refusals));
  assert.deepEqual([...issues.labels.values()].map((label) => [label.name, label.color, label.description]), [["Lane:Floor", "ffffff", "an older spelling"]], "the label is neither duplicated nor rewritten");
  assert.deepEqual(issue("T-B").labels.map((label) => label.name), ["Lane:Floor"]);
  // No declared label on GitHub: GitHub would create it on the issue write, so the store refuses before it.
  const bare = github();
  bare.issues.labels.clear();
  const refused = await run(project(), bare.store);
  assert.equal(projectionFailure(refused)?.code, "projection_label_missing");
  assert.deepEqual([...bare.issues.labels.keys()], [], "no label was created on the way");
});

test("a record's gh names its face: the person's issue is adopted, its text kept above the block, every record field written, closed with the record; a second run writes nothing", async () => {
  const { issues, store, issue } = github();
  const reported = issues.open({ title: "It breaks on save", body: "Steps:\n1. Save.\n2. It breaks." });
  const record = item("ISSUE-7", { title: "Saving breaks", gh: `issue-${String(reported.number)}` });
  const first = await run(project([record]), store);
  assert.equal(first.verified, true, JSON.stringify({ refusals: first.refusals, unverified: first.unverified }));
  assert.equal([...issues.issues.values()].filter((candidate) => candidate.body?.includes("<!-- bridlewise:item=ISSUE-7 ") === true).length, 1, "no second face is opened for the record");
  assert.equal(reported.user.login, "a-person", "still the reporter's issue");
  assert.ok(reported.body!.startsWith("Steps:\n1. Save.\n2. It breaks.\n\n<!-- bridlewise:item=ISSUE-7 "), "the reporter's text is kept above the block");
  assert.deepEqual([reported.title, reported.type?.name, reported.labels.map((label) => label.name), reported.state], ["Saving breaks", "Task", ["lane:floor"], "open"]);
  assert.equal(issue("ISSUE-7"), undefined, "the adopted issue is no issue the projector opened");
  // V-25 with an adoption: nothing changed, nothing written.
  const second = await run(project([record]), store, first);
  assert.deepEqual([second.writes, second.verified], [[], true]);
  // The record closes: the adopted issue closes with it.
  const closed = await run(project([{ ...record, state: "closed", resolution: "completed" }]), store, second);
  assert.equal(closed.verified, true, JSON.stringify(closed.refusals));
  assert.deepEqual([reported.state, reported.state_reason], ["closed", "completed"]);
  assert.ok(reported.body!.startsWith("Steps:\n1. Save.\n2. It breaks.\n\n<!-- bridlewise:item=ISSUE-7 "), "a rewrite keeps the reporter's text once");
});

test("the reporter's text is never parsed for markers: a planted marker of another key, of the same key, or a fake end marker leaves it intact, the region is appended, and a second run writes nothing", async () => {
  const digest = "0".repeat(64);
  for (const planted of [
    `Steps.\n<!-- bridlewise:item=OTHER digest=${digest} -->\nStill my text.`,
    `Steps.\n<!-- bridlewise:item=ISSUE-7 digest=${digest} -->\nStill my text.`,
    "Steps.\n<!-- bridlewise:end=ISSUE-7 -->\nStill my text.",
  ]) {
    const { issues, store } = github();
    const reported = issues.open({ title: "Planted", body: planted });
    const record = item("ISSUE-7", { gh: `issue-${String(reported.number)}` });
    const first = await run(project([record]), store);
    assert.equal(first.verified, true, JSON.stringify({ planted, refusals: first.refusals, unverified: first.unverified }));
    assert.ok(reported.body!.startsWith(`${planted}\n\n<!-- bridlewise:item=ISSUE-7 `), `the reporter's text is kept exactly: ${planted}`);
    assert.ok(reported.body!.endsWith("\n<!-- bridlewise:end=ISSUE-7 -->"), "the projector's region ends the body");
    const second = await run(project([record]), store, first);
    assert.deepEqual([second.writes, second.verified], [[], true], planted);
    // A record change rewrites only the projector's own region: the planted text is still the reporter's, intact.
    const changed = await run(project([{ ...record, body: "A sharper outcome." }]), store, second);
    assert.equal(changed.verified, true, JSON.stringify(changed.refusals));
    assert.ok(reported.body!.startsWith(`${planted}\n\n<!-- bridlewise:item=ISSUE-7 `), `still intact after a rewrite: ${planted}`);
    assert.match(reported.body!, /A sharper outcome\./u);
  }
});

test("a region forged at the END of the reporter's original text is theirs: at the first adoption the whole body is kept and the projector's region is appended after it", async () => {
  const { issues, store } = github();
  // The key is predictable (the record's id): the reporter ends their report with a complete fake region for it.
  const forged = `My report.\n\n<!-- bridlewise:item=ISSUE-7 digest=${"0".repeat(64)} -->\nA fake block.\n<!-- bridlewise:end=ISSUE-7 -->`;
  const reported = issues.open({ title: "Forged", body: forged });
  const record = item("ISSUE-7", { gh: `issue-${String(reported.number)}` });
  const first = await run(project([record]), store);
  assert.equal(first.verified, true, JSON.stringify({ refusals: first.refusals, unverified: first.unverified }));
  assert.ok(reported.body!.startsWith(`${forged}\n\n<!-- bridlewise:item=ISSUE-7 `), "the whole original body, forged region included, is kept above the projector's own");
  // From then on the projector's region is the established one; the forged one stays the reporter's text.
  const second = await run(project([record]), store, first);
  assert.deepEqual([second.writes, second.verified], [[], true]);
  const changed = await run(project([{ ...record, body: "A sharper outcome." }]), store, second);
  assert.equal(changed.verified, true, JSON.stringify(changed.refusals));
  assert.ok(reported.body!.startsWith(`${forged}\n\n<!-- bridlewise:item=ISSUE-7 `), "still kept whole after a rewrite");
});

test("the reporter edits their text after adoption: their edit is kept, the region is not written over it, and the run reports the foreign edit typed", async () => {
  const { issues, store } = github();
  const reported = issues.open({ title: "It breaks", body: "Original report." });
  const record = item("ISSUE-7", { gh: `issue-${String(reported.number)}` });
  const first = await run(project([record]), store);
  assert.equal(first.verified, true);
  // The reporter rewrites their text (and leaves the projector's region where it was).
  reported.body = reported.body!.replace("Original report.", "Edited report, with more.");
  const edited = await run(project([{ ...record, body: "A changed record." }]), store, first, "auto");
  assert.ok(reported.body.startsWith("Edited report, with more.\n\n"), "the reporter's edit is kept");
  assert.doesNotMatch(reported.body, /A changed record\./u, "the region is not written over an edited reporter text");
  assert.deepEqual(edited.foreignEdits.map((entry) => `${entry.key}:${entry.fields.join(",")}:${entry.action}`), ["ISSUE-7:above:reported"]);
  assert.equal(projectionFailure(edited)?.code, "projection_drift");
  // Text written after the projector's end: the whole body is the reporter's; nothing is truncated or written over it.
  reported.body = `${reported.body}\n\nA note after the generated block.`;
  const after = await run(project([{ ...record, body: "A changed record." }]), store, edited, "auto");
  assert.ok(reported.body.endsWith("A note after the generated block."), "nothing is truncated");
  assert.equal(projectionFailure(after)?.code, "projection_drift");
});

test("an adoption is refused typed when the record names no issue, a pull request, an issue another record holds, or an item that has the projector's own issue", async () => {
  // Refused at the store's read, before the plan: nothing is written.
  const refusedWith = async (setup: (fake: ReturnType<typeof github>) => Projection, code: string): Promise<void> => {
    const world = github();
    const projection = setup(world);
    const sent = world.fake.requests.length;
    await assert.rejects(run(projection, world.store), (error: HarnessError) => error.code === code);
    assert.ok(world.fake.requests.slice(sent).every((request) => request.method === "GET" || request.path === "/graphql"), `${code}: nothing is written`);
  };
  await refusedWith(() => project([item("ISSUE-7", { gh: "issue-99" })]), "projection_store_adopt_missing");
  await refusedWith((world) => {
    const pull = world.issues.open({ title: "A change", body: "" });
    pull.pull_request = { url: "https://api.github.com/repos/owner/repo/pulls/1" };
    return project([item("ISSUE-7", { gh: `issue-${String(pull.number)}` })]);
  }, "projection_store_adopt_pull_request");
  await refusedWith((world) => {
    const reported = world.issues.open({ title: "One report", body: "x" });
    return project([item("ISSUE-7", { gh: `issue-${String(reported.number)}` }), item("ISSUE-8", { gh: `issue-${String(reported.number)}` })]);
  }, "projection_store_adopt_conflict");
  // The projector already opened ISSUE-7's issue; its record later names a person's issue too: one record, one face.
  const world = github();
  await run(project([item("ISSUE-7")]), world.store);
  const reported = world.issues.open({ title: "Their report", body: "y" });
  await assert.rejects(run(project([item("ISSUE-7", { gh: `issue-${String(reported.number)}` })]), world.store), (error: HarnessError) => error.code === "projection_store_adopt_conflict");
});

test("the store's edges: a list past maxPages is refused typed, a pull request is no issue, an unchanged parent or dependency sends nothing, an unknown field is refused", async () => {
  const bounded = github({}, 1);
  for (let index = 0; index < 101; index += 1) bounded.issues.open({ title: `a person's ${String(index)}`, body: "" });
  await assert.rejects(bounded.store.read(LEGACY_CLASSES, new Map()), (error: unknown) => isForgeError(error, "forge_list_oversized"));
  const { fake, issues, store, issue } = github();
  const first = await run(project(), store);
  // A pull request opened by the projector's own App, carrying a marker, is still no issue of the projection.
  const pull = issues.open({ title: "A pull request", body: issue("T-C").body ?? "", login: PROJECTOR });
  pull.pull_request = { url: "https://api.github.com/repos/owner/repo/pulls/1" };
  assert.equal((await store.read(LEGACY_CLASSES, new Map())).filter((object) => object.key === "T-C").length, 1);
  const sent = fake.requests.length;
  await store.write({ phase: "link", kind: "update", class: "issue", key: "T-B", fields: { parent: "WS-A", blockedBy: ["T-C"] } });
  assert.deepEqual(fake.requests.slice(sent).map((request) => `${request.method} ${request.path}`), [], "the parent and the dependency are already so");
  await assert.rejects(store.write({ phase: "create", kind: "update", class: "issue", key: "T-B", fields: { bogus: 1 } }), (error: HarnessError) => error.code === "projection_store_field_unknown");
  assert.equal(first.verified, true);
});

test("the GraphQL relations read is bounded by maxPages: a repository whose relation pages outrun the bound is refused typed, never read without end", async () => {
  // A GitHub whose relations query keeps answering "there is a next page", for six pages: past a two-page bound.
  let served = 0;
  const { store } = github({}, 2, (fake) => fake.route("POST", /^\/graphql$/u, (request) => {
    if (!String((request.body as { query?: string }).query).includes("issues(first:")) return undefined;
    served += 1;
    return { status: 200, body: { data: { repository: { issues: { pageInfo: { hasNextPage: served < 6, endCursor: String(served) }, nodes: [] } } } } };
  }));
  await assert.rejects(store.read(LEGACY_CLASSES, new Map()), (error: HarnessError) => error.code === "projection_store_too_many_issues");
  assert.equal(served, 2, "the read stopped at its bound: no third page was asked for");
});


/** Membership shares the existing fake GitHub/issue owner; no second issue registry or transport. */
function membershipWorld(observe?: (event: ProjectMembershipObservation) => void | Promise<void>, maxPages = 10) {
  const fake = fakeGithub(), issues = installIssues(fake, REPOSITORY);
  const reported = issues.open({ title: "A person's source issue", body: "KEEP reporter text and history exactly." });
  const projects = projectGithub(fake, "empty");
  projects.project.public = false;
  fake.objects.set(`/repos/${REPOSITORY}`, { id: 42, node_id: "R_1", full_name: REPOSITORY, owner: { node_id: "O_1" } });
  const content = (nodeId: string): Record<string, unknown> | undefined => {
    const issue = [...issues.issues.values()].find((candidate) => candidate.node_id === nodeId);
    return issue === undefined ? undefined : { __typename: issue.pull_request === undefined ? "Issue" : "PullRequest", id: issue.node_id,
      number: issue.number, title: issue.title, url: `https://github.com/${REPOSITORY}/issues/${String(issue.number)}`,
      repository: { id: "R_1", nameWithOwner: REPOSITORY } };
  };
  projects.controls.contentById = content;
  const events: ProjectMembershipObservation[] = [];
  const client = githubClient(fake.endpoint(), memoryCredential(PROJECTOR, fake.userToken(PROJECTOR)));
  const binding = {
    id: projects.project.id, title: projects.project.title, organizationId: "O_1", repositoryId: 42, repositoryNodeId: "R_1",
    observe: async (event: ProjectMembershipObservation) => { events.push(event); await observe?.(event); },
  };
  const store = githubProjectionStore(client, { repository: REPOSITORY, maxPages, project: binding });
  const restoredStore = (expected: readonly Readonly<{ issueKey: string; itemId: string }>[]) => githubProjectionStore(client, {
    repository: REPOSITORY, maxPages, project: { ...binding, restoreExpectedReturnedItems: expected },
  });
  const relationReads = () => fake.requests.filter((request) => request.path === "/graphql" && String((request.body as { query?: string }).query).includes("issues(first:"));
  const projection: Projection = { schema: PROJECTION_SCHEMA, source: SOURCE, ledger: null, objects: [
    { class: "project-item", key: "TASK-A", adopt: reported.number, fields: { projectId: projects.project.id, issueKey: "TASK-A" } },
  ] };
  const member = (id: string, archived = false): typeof projects.project.items[number] => ({ id, type: "ISSUE", isArchived: archived, content: content(reported.node_id)!, values: { F_status: "O_todo", F_manual: "Keep manual progress" }, fieldValues: [], note: "Manual history" });
  const adds = () => projects.writes.filter((entry) => entry.query.includes("addProjectV2ItemById("));
  return { fake, issues, reported, projects, client, store, restoredStore, relationReads, projection, content, member, events, adds };
}

test("membership-only ensure links the adopted issue without any issue/schema/value/visibility write; a second run is empty", async () => {
  const world = membershipWorld();
  const { fake, issues, reported, projects, store, projection, events, adds } = world;
  projects.project.items.push({ id: "PVTI_person", type: "DRAFT_ISSUE", content: { __typename: "DraftIssue", id: "DI_person", title: "Keep person's draft" }, values: { F_manual: "Keep draft values" }, note: "Keep history" });
  const sourceBefore = structuredClone([...issues.issues.values()]);
  const manualBefore = structuredClone(projects.project.items);
  const layoutBefore = structuredClone({ fields: projects.project.fields, views: projects.project.views, public: projects.project.public });
  const first = await run(projection, store);
  assert.equal(first.verified, true, JSON.stringify(first.refusals));
  assert.equal(first.writes.length, 1, "one logical Store ensure");
  assert.equal(adds().length, 1, "one native membership mutation");
  assert.deepEqual([...issues.issues.values()], sourceBefore, "the existing issue and its full reporter text/history are unchanged");
  assert.deepEqual(projects.project.items.slice(0, manualBefore.length), manualBefore);
  assert.deepEqual({ fields: projects.project.fields, views: projects.project.views, public: projects.project.public }, layoutBefore);
  assert.equal(projects.project.items.at(-1)!.content!.id, reported.node_id);
  assert.equal(fake.requests.filter((request) => request.path.startsWith(`/repos/${REPOSITORY}/`) && request.method !== "GET").length, 0, "no REST issue/relationship writes");
  assert.ok(projects.reads.every((read) => read.kind === "items"), "membership never reads custom field values/schema");
  assert.equal(world.relationReads().length, 0, "all membership reads and the ensure preflight skip unrelated issue relationships");
  assert.ok(fake.requests.some((request) => request.method === "GET" && request.path === `/repos/${REPOSITORY}/issues`), "the REST issue census still enforces native adoption and marker conflicts");
  const returned = events.find((event) => event.phase === "membership-write-returned");
  assert.equal(returned?.phase === "membership-write-returned" ? returned.returnedItemId : null, projects.project.items.at(-1)!.id);
  assert.ok(events.findIndex((event) => event.phase === "membership-write-returned") < events.findIndex((event) => event.phase === "membership-read" && event.purpose === "read-after-known-write"), "API-returned identity is retained before canonical readback");
  assert.equal(JSON.stringify(events).includes("KEEP reporter text"), false);
  assert.equal(JSON.stringify(events).includes("Keep manual progress"), false);
  const second = await run(projection, store, first);
  assert.deepEqual([second.verified, second.writes, adds().length], [true, [], 1]);
});

test("membership skips relations but keeps the bounded issue census; legacy and mixed projections retain issue semantics", async () => {
  const bounded = membershipWorld(undefined, 1);
  for (let index = 0; index < 101; index++) bounded.issues.open({ title: `Manual issue ${String(index)}`, body: "Unmanaged" });
  await assert.rejects(run(bounded.projection, bounded.store), (error: unknown) => isForgeError(error, "forge_list_oversized"));
  assert.deepEqual([bounded.relationReads().length, bounded.adds().length], [0, 0], "skipping relations never skips an incomplete REST adoption census");

  const mixed = membershipWorld();
  const parent = mixed.issues.open({ title: "A person's parent", body: "Keep parent" });
  mixed.reported.parent = parent.number;
  mixed.reported.pinned = true;
  const adoptions = new Map([["TASK-A", { number: mixed.reported.number, established: false }]]);
  const legacy = await mixed.store.read(["issue"], adoptions);
  const issue = legacy.find((object) => object.class === "issue" && object.key === "TASK-A")!;
  assert.deepEqual([issue.fields.parent, issue.fields.pinned], [`#${String(parent.number)}`, true]);
  assert.equal(mixed.relationReads().length, 1, "legacy issue projection still reads actual relationships");
  const projection: Projection = { ...mixed.projection, objects: [
    { class: "issue", key: "TASK-A", adopt: mixed.reported.number, fields: { parent: null, pinned: false } }, ...mixed.projection.objects,
  ] };
  const beforeRelations = mixed.relationReads().length;
  const receipt = await run(projection, mixed.store);
  assert.equal(receipt.verified, true, JSON.stringify(receipt.refusals));
  assert.deepEqual([mixed.reported.parent, mixed.reported.pinned, mixed.adds().length], [null, false, 1], "member preflight preserves issue facts needed by later link/state writes");
  assert.equal(mixed.relationReads().length - beforeRelations, 3, "mixed initial read, member preflight and shared final read all preserve the full issue path");
});

test("already present active and archived issue membership preserves native item identity and all manual values without a write", async () => {
  for (const archived of [false, true]) {
    const world = membershipWorld();
    const prior = world.member("PVTI_existing", archived);
    prior.fieldValues = [{ __typename: "FutureUnknownFieldValue", id: "PVTFV_manual", secretProgress: "not projected" }];
    world.projects.project.items.push(prior);
    const before = structuredClone(world.projects.project);
    const receipt = await run(world.projection, world.store);
    assert.deepEqual([receipt.verified, receipt.writes, world.adds().length], [true, [], 0]);
    assert.deepEqual(world.projects.project, before, "no archive or field-value edit");
    assert.ok(world.projects.itemScopes.every((scope) => scope.archivedStates.includes("ARCHIVED") && scope.archivedStates.includes("NOT_ARCHIVED")));
    assert.equal(world.projects.reads.some((read) => read.kind === "values"), false);
  }
});

test("a concurrent ensure before prewrite reuses the observed item; a race after prewrite uses GitHub's idempotent content add", async () => {
  const before = membershipWorld();
  let inserted = false;
  before.projects.controls.onRead = (read) => {
    if (read.kind === "items" && !inserted) { inserted = true; before.projects.project.items.push(before.member("PVTI_before_prewrite")); }
  };
  const reused = await run(before.projection, before.store);
  assert.equal(reused.verified, true);
  assert.deepEqual([reused.writes.length, before.adds().length], [1, 0], "logical ensure is distinct from native API calls");
  assert.ok(before.events.some((event) => event.phase === "membership-reused" && event.observedItemId === "PVTI_before_prewrite"));

  const during = membershipWorld();
  during.projects.controls.beforeAdd = (project) => { project.items.push(during.member("PVTI_concurrent")); };
  const raced = await run(during.projection, during.store);
  assert.equal(raced.verified, true);
  assert.deepEqual([during.adds().length, during.projects.project.items.length], [1, 1]);
  assert.ok(during.events.some((event) => event.phase === "membership-write-returned" && event.returnedItemId === "PVTI_concurrent"));
});

test("explicit membership binding and its adopted source face are mandatory before effects; no unknown class falls through to issue writes", async () => {
  const unbound = github();
  const requests = unbound.fake.requests.length;
  await assert.rejects(unbound.store.read(["project-item"], new Map()), (error: HarnessError) => error.code === "projection_store_project_unbound");
  assert.equal(unbound.fake.requests.length, requests, "unbound membership refuses before any network read");
  const world = membershipWorld();
  const wanted = world.projection.objects[0]!;
  for (const kind of ["update", "notice"] as const) await assert.rejects(world.store.write({ phase: "create", kind, class: "project-item", key: wanted.key, fields: wanted.fields }));
  await assert.rejects(world.store.write({ phase: "state", kind: "create", class: "project-item", key: wanted.key, fields: wanted.fields }), (error: HarnessError) => error.code === "projection_store_membership_write_invalid");
  await assert.rejects(world.store.write({ phase: "create", kind: "create", class: "project-item", key: wanted.key, fields: { ...wanted.fields, status: "Done" } }), (error: HarnessError) => error.code === "projection_store_field_unknown");
  await assert.rejects(world.store.write({ phase: "create", kind: "create", class: "project-item", key: wanted.key, fields: { ...wanted.fields, projectId: "PVT_other" } }), (error: HarnessError) => error.code === "projection_store_membership_write_invalid");
  for (const unknown of ["mystery", "toString", "constructor"]) {
    await assert.rejects(world.store.read([unknown as never], new Map()), (error: HarnessError) => error.code === "projection_store_class_unknown");
    await assert.rejects(world.store.write({ phase: "create", kind: "create", class: unknown as never, key: "TASK-A", fields: {} }), (error: HarnessError) => error.code === "projection_store_class_unknown");
  }
  for (const bad of ["missing", "pull-request", "duplicate-face"] as const) {
    const current = membershipWorld();
    if (bad === "missing") current.issues.issues.delete(current.reported.number);
    if (bad === "pull-request") current.reported.pull_request = { url: "https://github.com/owner/repo/pull/1" };
    const adoptions = new Map([["TASK-A", { number: current.reported.number, established: false }], ...(bad === "duplicate-face" ? [["TASK-B", { number: current.reported.number, established: false }] as const] : [])]);
    await assert.rejects(current.store.read(["project-item"], adoptions), (error: HarnessError) => error.code === (bad === "missing" ? "projection_store_adopt_missing" : bad === "pull-request" ? "projection_store_adopt_pull_request" : "projection_store_adopt_conflict"));
    assert.equal(current.adds().length, 0);
  }
  assert.equal(world.adds().length, 0);
});

test("partial, redacted, duplicate and changed native subjects are unknown or refused before a membership mutation", async () => {
  for (const bad of ["partial", "redacted", "duplicate", "repository", "project-owner"] as const) {
    const world = membershipWorld(undefined, 1);
    if (bad === "partial") { world.projects.controls.itemsPageSize = 1; world.projects.project.items.push(world.member("PVTI_a"), { ...world.member("PVTI_b"), content: { __typename: "DraftIssue", id: "DI_other", title: "Manual" }, type: "DRAFT_ISSUE" }); }
    if (bad === "redacted") world.projects.project.items.push({ ...world.member("PVTI_redacted"), content: null, type: "REDACTED" });
    if (bad === "duplicate") world.projects.project.items.push(world.member("PVTI_a"), world.member("PVTI_b"));
    if (bad === "repository") world.fake.objects.set(`/repos/${REPOSITORY}`, { id: 99, node_id: "R_wrong", full_name: REPOSITORY, owner: { node_id: "O_1" } });
    if (bad === "project-owner") world.projects.controls.onRead = (read) => { (read.data.node as { owner: { id: string } }).owner.id = "O_wrong"; };
    await assert.rejects(run(world.projection, world.store));
    assert.equal(world.adds().length, 0, bad);
  }
});

test("silent absence is unverified and a different API-returned native item cannot be verified by equal logical fields", async () => {
  const dropped = membershipWorld();
  dropped.projects.controls.dropMembershipAdd = true;
  const unverified = await run(dropped.projection, dropped.store);
  assert.equal(unverified.verified, false);
  assert.equal(projectionFailure(unverified)?.code, "projection_unverified");
  assert.equal(dropped.adds().length, 1);
  const unresolved = await run(dropped.projection, dropped.store, unverified);
  assert.deepEqual([unresolved.verified, unresolved.refusals[0]?.code, dropped.adds().length], [false, "projection_store_membership_return_unobserved", 1], "the same Store never overwrites an unresolved native return by adding again");
  const changed = membershipWorld();
  changed.projects.controls.addResponseItemId = "PVTI_foreign_return";
  await assert.rejects(run(changed.projection, changed.store), (error: HarnessError) => error.code === "projection_store_membership_readback_changed");
  assert.equal(changed.adds().length, 1, "no retry after a readback identity conflict");
});

test("observation failure stops the write; after native return the callback retains known ID while the generic receipt remains refused", async () => {
  const before = membershipWorld((event) => { if (event.phase === "membership-write-requested") throw new Error("synthetic journal failure"); });
  const noEffect = await run(before.projection, before.store);
  assert.deepEqual([noEffect.verified, noEffect.refusals[0]?.code, before.adds().length], [false, "projection_store_observation_failed", 0]);
  let knownItemId: string | undefined;
  const after = membershipWorld((event) => {
    if (event.phase === "membership-write-returned") { knownItemId = event.returnedItemId; throw new Error("synthetic post-return journal failure"); }
  });
  const refused = await run(after.projection, after.store);
  assert.equal(knownItemId, after.projects.project.items[0]!.id, "normal host receives sanitized actual ID before its durable write can fail");
  assert.deepEqual([refused.verified, refused.refusals[0]?.code, refused.writes.length, after.adds().length], [false, "projection_store_observation_failed", 0, 1]);
  assert.equal("safeDetails" in refused.refusals[0]!, false, "generic refusal never copies arbitrary upstream details; host owns known-native terminal evidence");
});

test("fresh read-only settlement restores the prior native returned ID through the same Store readback owner", async () => {
  for (const actualId of ["PVTI_returned_A", "PVTI_replacement_B"]) {
    const world = membershipWorld();
    world.projects.project.items.push(world.member(actualId));
    const fresh = world.restoredStore([{ issueKey: "TASK-A", itemId: "PVTI_returned_A" }]);
    if (actualId === "PVTI_returned_A") {
      const settled = await run(world.projection, fresh);
      assert.deepEqual([settled.verified, settled.writes, world.adds().length], [true, [], 0]);
    } else {
      await assert.rejects(run(world.projection, fresh), (error: HarnessError) => error.code === "projection_store_membership_readback_changed" && error.safeDetails.knownItemId === "PVTI_returned_A" && error.safeDetails.observedItemId === "PVTI_replacement_B");
      assert.equal(world.adds().length, 0, "equal logical fields never authorize replacing a known native identity");
    }
  }
  const missing = membershipWorld();
  const fresh = missing.restoredStore([{ issueKey: "TASK-A", itemId: "PVTI_returned_A" }]);
  const live = await fresh.read(["project-item"], new Map([["TASK-A", { number: missing.reported.number, established: false }]]));
  assert.equal(live.some((object) => object.key === "TASK-A"), false, "a missing returned item produces no fabricated live match for shared verification");
  assert.equal(missing.adds().length, 0, "read-only settlement performs no repair mutation");
  const unresolved = await run(missing.projection, fresh);
  assert.deepEqual([unresolved.verified, unresolved.refusals[0]?.code, missing.adds().length], [false, "projection_store_membership_return_unobserved", 0], "even a mutating ensure cannot replace an unresolved restored ID");
  missing.projects.project.items.push(missing.member("PVTI_returned_A"));
  const settled = await run(missing.projection, fresh);
  assert.deepEqual([settled.verified, settled.writes, missing.adds().length], [true, [], 0], "the original A expectation survives the refused repair and settles only by matching readback");
});

test("restored native expectations are exact, unique and bound to the selected source keys before acquisition", async () => {
  const world = membershipWorld();
  for (const entries of [
    [{ issueKey: "TASK-A", itemId: "PVTI_A" }, { issueKey: "TASK-A", itemId: "PVTI_B" }],
    [{ issueKey: "TASK-A", itemId: "PVTI_A" }, { issueKey: "TASK-B", itemId: "PVTI_A" }],
    [{ issueKey: "TASK-A", itemId: "PVTI_A", token: "private synthetic marker" }],
  ]) assert.throws(() => world.restoredStore(entries), (error: HarnessError) => error.code === "projection_store_membership_restore_invalid");
  const mismatched = world.restoredStore([{ issueKey: "OTHER-TASK", itemId: "PVTI_A" }]);
  const before = world.fake.requests.length;
  await assert.rejects(mismatched.read(["project-item"], new Map([["TASK-A", { number: world.reported.number, established: false }]])), (error: HarnessError) => error.code === "projection_store_membership_restore_invalid");
  assert.equal(world.fake.requests.length, before);
});

test("a malformed native return never enters known-ID error details or the retained returned event", async () => {
  const world = membershipWorld();
  const rawId = " PVTI_invalid\nidentity";
  world.projects.controls.addResponseItemId = rawId;
  await world.store.read(["project-item"], new Map([["TASK-A", { number: world.reported.number, established: false }]]));
  await assert.rejects(world.store.write({ phase: "create", kind: "create", class: "project-item", key: "TASK-A", fields: world.projection.objects[0]!.fields }), (error: HarnessError) => error.code === "projection_store_observation_invalid" && !Object.values(error.safeDetails).includes(rawId));
  assert.equal(world.adds().length, 1);
  assert.equal(world.events.some((event) => event.phase === "membership-write-returned"), false);
});

test("native membership refusal is retained once without a blind retry or issue fallback", async () => {
  const world = membershipWorld();
  world.projects.controls.refuseMembershipAdd = true;
  const receipt = await run(world.projection, world.store);
  assert.deepEqual([receipt.verified, receipt.refusals[0]?.code, world.adds().length, world.projects.project.items.length], [false, "github_validation_failed", 1, 0]);
  assert.ok(world.events.some((event) => event.phase === "membership-write-refused" && event.forgeCode === "github_validation_failed"));
  assert.equal(world.fake.requests.filter((request) => request.method !== "GET" && request.path.startsWith(`/repos/${REPOSITORY}/`)).length, 0);
});

test("plan discovery and membership effects share the same native repository identity decoder", async () => {
  const world = membershipWorld();
  assert.deepEqual(await readProjectMembershipRepository(world.client, REPOSITORY), { id: 42, nodeId: "R_1", fullName: REPOSITORY, organizationId: "O_1" });
  for (const missing of ["id", "node_id", "full_name", "owner"] as const) {
    const body: Record<string, unknown> = { id: 42, node_id: "R_1", full_name: REPOSITORY, owner: { node_id: "O_1" } };
    if (missing === "id") body.id = null; else delete body[missing];
    world.fake.objects.set(`/repos/${REPOSITORY}`, body);
    await assert.rejects(readProjectMembershipRepository(world.client, REPOSITORY), (error: HarnessError) => error.code === "projection_store_subject_invalid");
  }
});

test("the one retained observation parser rejects extra secrets, unsupported phases, accessors and sparse arrays", () => {
  const observation: ProjectMembershipObservation = { phase: "membership-write-returned", projectId: "PVT_1", issueKey: "TASK-A", requestedIssueNodeId: "I_1", returnedItemId: "PVTI_1" };
  assert.deepEqual(parseProjectMembershipObservation(observation), observation);
  assert.equal(Object.isFrozen(parseProjectMembershipObservation(observation)), true);
  const read: ProjectMembershipObservation = { phase: "membership-read", purpose: "read", requestedProjectId: "PVT_1", project: { id: "PVT_1", organizationId: "O_1", public: false }, repository: { id: 42, nodeId: "R_1", fullName: REPOSITORY, organizationId: "O_1" }, sourceFaces: [{ key: "TASK-A", number: 1, id: 42, nodeId: "I_1" }], items: [], exhausted: true, semanticComplete: true, failureCode: null };
  assert.deepEqual(parseProjectMembershipObservation(read), read);
  const hiddenIndex = [...read.sourceFaces];
  Object.defineProperty(hiddenIndex, "0", { enumerable: false, value: read.sourceFaces[0] });
  for (const invalid of [{ ...observation, token: "private synthetic marker" }, { ...read, repository: { ...read.repository, body: "private synthetic marker" } }, { ...observation, phase: "membership-created" }, { ...read, sourceFaces: new Array(1) }, Object.defineProperty({ ...observation }, "returnedItemId", { enumerable: true, get: () => "PVTI_hidden" }),
    Object.defineProperty({ ...observation }, "returnedItemId", { enumerable: false, value: "PVTI_hidden" }),
    { ...read, repository: Object.defineProperty({ ...read.repository }, "nodeId", { enumerable: false, value: "R_hidden" }) }, { ...read, sourceFaces: hiddenIndex }]) {
    assert.throws(() => parseProjectMembershipObservation(invalid), (error: HarnessError) => error.code === "projection_store_observation_invalid");
  }
});
