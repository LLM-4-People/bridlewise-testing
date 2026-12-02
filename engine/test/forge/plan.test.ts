/**
 * `harness forge plan|apply|audit` (`plan.ts`, `live-state.ts`) against the
 * fake GitHub: create, update, unchanged, refused (an unresolved reference,
 * a plan refusal on one object), unmanaged and retired objects; apply sends
 * only a whole plan and verifies it; a budget refusal stops the run typed;
 * and the whole declaration set plans, applies and converges to zero drift.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { runForgeCli } from "../../src/workflow/forge/cli.ts";
import { forgeDeclarations } from "../../src/workflow/forge/declarations.ts";
import { forgeFileSources, syncForgeFiles } from "../../src/workflow/forge/generated-files.ts";
import { isForgeError } from "../../src/workflow/forge/codes.ts";
import { memoryCredential } from "../../src/workflow/forge/credentials.ts";
import { rulesetWithGithubDefaults, type ForgeObject } from "../../src/workflow/forge/forge-state.ts";
import { classifyGithubAnswer, githubClient } from "../../src/workflow/forge/github.ts";
import { KIND_ADAPTERS, readProjectItems, type ProjectItemsRead } from "../../src/workflow/forge/live-state.ts";
import { maintainerCli } from "../../src/workflow/forge/maintainer-cli.ts";
import { forgeApply, forgePlan } from "../../src/workflow/forge/plan.ts";
import { looseningOf, movedPremisesUnmet } from "../../src/workflow/forge/strictness.ts";
import { fakeGithub, type FakeGithub } from "./fake-github.ts";
import { temporaryKeyHome } from "./forge-key-home.ts";
import { SETTINGS, SOURCES, TRUNK } from "./forge-settings.ts";
import { createTempDir } from "../support/temp-dir.ts";

const ORG = "LLM-4-People";
const REPO = TRUNK;

function contextOf(fake: FakeGithub) {
  return { client: githubClient(fake.endpoint(), memoryCredential("user:maintainer", fake.userToken("maintainer"))), organization: ORG, maxPages: 10 };
}

function object(kind: ForgeObject["kind"], key: string, desired: unknown, scope: ForgeObject["scope"] = { kind: "repo", repository: REPO }, unavailableOnPlan: readonly string[] = []): ForgeObject {
  return { kind, scope, key, file: `${kind}/${key}.json`, desired, unavailableOnPlan };
}

function entry(plan: Awaited<ReturnType<typeof forgePlan>>, kind: string, key: string) {
  const found = plan.entries.find((candidate) => candidate.kind === kind && candidate.key === key);
  assert.ok(found !== undefined, `${kind} ${key} is planned`);
  return found;
}

test("plan, apply, verify: create and update what differs, leave the rest, report the undeclared, retire the declared retired, and refuse a partial plan", async () => {
  const fake = fakeGithub();
  const rulesets = `/repos/${ORG}/${REPO}/rulesets`;
  fake.collection(rulesets, [
    { name: "trunk", source_type: "Repository", target: "branch", enforcement: "active", rules: [{ type: "deletion" }], bypass_actors: [] },
    { name: "protect-release-tags", source_type: "Repository", target: "tag", rules: [] },
    { name: "hand-made", source_type: "Repository", target: "branch", rules: [] },
    { name: "baseline", source_type: "Organization", target: "branch", rules: [] },
  ], "id", { source_type: "Repository" });
  fake.collection(`/repos/${ORG}/${REPO}/labels`, [{ name: "bug", color: "d73a4a", description: "" }, { name: "lane:gh-1", color: "000000", description: "old" }], "name");
  fake.objects.set(`/repos/${ORG}/${REPO}`, { name: REPO, allow_squash_merge: true, has_wiki: false });
  fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
  const objects: ForgeObject[] = [
    object("repository-settings", REPO, { allow_squash_merge: false, has_wiki: false }),
    object("ruleset", "trunk", { name: "trunk", target: "branch", enforcement: "active", rules: [{ type: "deletion" }], bypass_actors: [] }),
    object("ruleset", "product", { name: "product", target: "branch", enforcement: "active", rules: [{ type: "creation" }], bypass_actors: [{ actor_id: { $ref: "app", name: "publisher" }, actor_type: "Integration", bypass_mode: "always" }] }),
    object("label", "lane:gh-1", { name: "lane:gh-1", color: "5319e7", description: "Work of the GH-1 writer lane" }),
    object("label", "area:engine", { name: "area:engine", color: "1d76db", description: "The engine" }),
  ];
  const retired = [{ kind: "ruleset", repository: REPO, name: "protect-release-tags" }] as const;
  const context = contextOf(fake);
  const plan = await forgePlan(context, objects, retired);
  assert.equal(entry(plan, "repository-settings", REPO).action, "update");
  assert.deepEqual(entry(plan, "repository-settings", REPO).differences, ["/allow_squash_merge"]);
  assert.equal(entry(plan, "ruleset", "trunk").action, "unchanged");
  assert.equal(entry(plan, "ruleset", "product").action, "refused");
  assert.equal(entry(plan, "ruleset", "product").code, "forge_reference_unresolved");
  assert.equal(entry(plan, "label", "lane:gh-1").action, "update");
  assert.deepEqual([...entry(plan, "label", "lane:gh-1").differences!].sort(), ["/color", "/description"]);
  assert.equal(entry(plan, "label", "area:engine").action, "create");
  assert.equal(entry(plan, "ruleset", "protect-release-tags").action, "retire");
  assert.equal(entry(plan, "ruleset", "hand-made").action, "unmanaged");
  assert.equal(entry(plan, "label", "bug").action, "unmanaged");
  assert.ok(!plan.entries.some((candidate) => candidate.key === "baseline"), "the organisation's ruleset is not the repository's");
  assert.equal(plan.complete, false);
  assert.ok(plan.drift.some((candidate) => candidate.key === "hand-made"), "an undeclared ruleset is drift");
  assert.ok(!plan.drift.some((candidate) => candidate.key === "bug"), "an undeclared label is reported, not drift");
  // A partial plan is never applied: nothing was written.
  const writesBefore = fake.requests.filter((request) => request.method !== "GET").length;
  await assert.rejects(forgeApply(context, objects, retired), (error: unknown) => isForgeError(error, "forge_plan_incomplete"));
  assert.equal(fake.requests.filter((request) => request.method !== "GET").length, writesBefore);
  // Once the App exists, the whole plan applies and verifies.
  fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 1, installations: [{ id: 77, app_id: 1234, app_slug: "bridlewise-publisher" }] });
  // Retiring a ruleset weakens protection: refused, nothing written, until it is acknowledged by id.
  const before = fake.requests.filter((request) => request.method !== "GET").length;
  await assert.rejects(forgeApply(context, objects, retired), (error: unknown) => isForgeError(error, "forge_loosening_unacknowledged") && error.message.includes(`ruleset:${REPO}:protect-release-tags`));
  assert.equal(fake.requests.filter((request) => request.method !== "GET").length, before, "nothing was written");
  const outcome = await forgeApply(context, objects, retired, new Set([`ruleset:${REPO}:protect-release-tags`]));
  assert.deepEqual(outcome.acceptedLoosening, [{ id: `ruleset:${REPO}:protect-release-tags`, loosening: ["deletes the ruleset"] }], "the acknowledgement is in the receipt");
  assert.deepEqual(outcome.applied.map((applied) => `${applied.action} ${applied.kind} ${applied.key}`).sort(), [
    "create label area:engine", "create ruleset product", "retire ruleset protect-release-tags", "update label lane:gh-1", `update repository-settings ${REPO}`,
  ]);
  const created = (fake.objects.get(rulesets) as { name: string; bypass_actors?: { actor_id: number }[] }[]).find((ruleset) => ruleset.name === "product");
  assert.equal(created?.bypass_actors?.[0]?.actor_id, 1234, "the reference was resolved to the App's id");
  assert.deepEqual(outcome.verification.drift.map((drift) => `${drift.action} ${drift.key}`), ["unmanaged hand-made"]);
  assert.equal(outcome.verified, false, "the undeclared ruleset is still drift after the apply: the apply did not converge");
  assert.ok(outcome.verification.entries.filter((verified) => verified.action !== "unmanaged").every((verified) => verified.action === "unchanged"));
});

test("one object's refusal is that object's (plan, permission); a budget refusal stops the whole run with when to resume", async () => {
  const fake = fakeGithub();
  fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
  const objects: ForgeObject[] = [
    object("actions-permissions", REPO, { enabled: true }),
    object("actions-workflow", REPO, { default_workflow_permissions: "read" }),
    object("immutable-releases", REPO, { enabled: true }),
  ];
  fake.objects.set(`/repos/${ORG}/${REPO}/actions/permissions/workflow`, { default_workflow_permissions: "read" });
  fake.refuseNext({ path: new RegExp(`^/repos/${ORG}/${REPO}/actions/permissions$`, "u") }, { status: 403, message: "Upgrade to GitHub Pro or make this repository public to enable this feature." });
  // The allowed-actions list answers 409 until "selected" is on (measured live): it reads as not declared yet, a create.
  objects.push(object("actions-selected", REPO, { github_owned_allowed: true, verified_allowed: false, patterns_allowed: [] }));
  fake.refuseNext({ path: /\/actions\/permissions\/selected-actions$/u }, { status: 409, message: "Selected actions are not enabled for this repository." });
  const plan = await forgePlan(contextOf(fake), objects, []);
  assert.equal(entry(plan, "actions-permissions", REPO).action, "refused");
  assert.equal(entry(plan, "actions-permissions", REPO).code, "unavailable_on_plan");
  assert.equal(entry(plan, "actions-workflow", REPO).action, "unchanged");
  assert.equal(entry(plan, "immutable-releases", REPO).action, "update", "absent immutable releases read as disabled");
  assert.equal(entry(plan, "actions-selected", REPO).action, "create");
  fake.refuseNext({ path: /\/actions\/permissions\/workflow$/u }, { status: 403, message: "API rate limit exceeded", headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 600) } });
  await assert.rejects(forgePlan(contextOf(fake), objects, []), (error: unknown) => isForgeError(error, "github_rate_limited") && typeof error.facts.resetAt === "string");
});

test("fields the plan does not allow are recorded and never written", async () => {
  const fake = fakeGithub();
  fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
  fake.collection(`/orgs/${ORG}/code-security/configurations`, []);
  const security = object("security-configuration", "baseline", { name: "baseline", secret_scanning: "enabled", secret_scanning_validity_checks: "enabled" }, { kind: "org" }, ["secret_scanning_validity_checks"]);
  // Its attachment is its own object: the declared repositories only (the organisation holds others), selected by id.
  fake.objects.set(`/repos/${ORG}/${REPO}`, { name: REPO });
  fake.objects.set(`/repos/${ORG}/not-governed`, { name: "not-governed" });
  const attachment = object("security-configuration-repositories", "baseline", { repositories: [REPO], default_for_new_repos: "none" }, { kind: "org" });
  const context = contextOf(fake);
  const plan = await forgePlan(context, [security, attachment], []);
  assert.deepEqual(entry(plan, "security-configuration", "baseline").unavailableOnPlan, ["secret_scanning_validity_checks"]);
  const outcome = await forgeApply(context, [security, attachment], []);
  assert.equal(outcome.verification.drift.length, 0);
  assert.equal(outcome.verified, true);
  const sent = fake.requests.find((request) => request.method === "POST" && request.path.endsWith("/code-security/configurations"));
  assert.deepEqual(sent?.body, { name: "baseline", secret_scanning: "enabled" });
  const repositoryId = (await contextOf(fake).client.rest<{ id: number }>({ method: "GET", path: `/repos/${ORG}/${REPO}` })).data.id;
  assert.ok(fake.requests.some((request) => request.path.endsWith("/attach") && JSON.stringify(request.body) === JSON.stringify({ scope: "selected", selected_repository_ids: [repositoryId] })), "the declared repository, by id");
  assert.ok(!fake.requests.some((request) => request.path.endsWith("/attach") && (request.body as { scope?: string }).scope === "all"), "never every repository");
  assert.ok(fake.requests.some((request) => request.path.endsWith("/defaults") && JSON.stringify(request.body) === JSON.stringify({ default_for_new_repos: "none" })));
  // A repository attached by hand is drift, and detaching it is a loosening the plan names.
  const notGoverned = (await contextOf(fake).client.rest<{ id: number }>({ method: "GET", path: `/repos/${ORG}/not-governed` })).data.id;
  const configurationId = (fake.objects.get(`/orgs/${ORG}/code-security/configurations`) as { id: number; name: string }[]).find((item) => item.name === "baseline")!.id;
  await contextOf(fake).client.rest({ method: "POST", path: `/orgs/${ORG}/code-security/configurations/${String(configurationId)}/attach`, body: { scope: "selected", selected_repository_ids: [notGoverned] } });
  const drifted = entry(await forgePlan(contextOf(fake), [security, attachment], []), "security-configuration-repositories", "baseline");
  assert.equal(drifted.action, "update");
  assert.deepEqual(drifted.loosening, [`repositories ["${REPO}","not-governed"] -> ["${REPO}"]`]);
  // The detach is applied only with its acknowledgement, and leaves the declared repositories alone.
  await assert.rejects(forgeApply(contextOf(fake), [security, attachment], []), (error: unknown) => isForgeError(error, "forge_loosening_unacknowledged"));
  await forgeApply(contextOf(fake), [security, attachment], [], new Set(["security-configuration-repositories:org:baseline"]));
  assert.ok(fake.requests.some((request) => request.method === "DELETE" && request.path === `/orgs/${ORG}/code-security/configurations/detach` && JSON.stringify(request.body) === JSON.stringify({ selected_repository_ids: [notGoverned] })), "the hand-attached repository is detached by id");
  assert.equal(entry(await forgePlan(contextOf(fake), [security, attachment], []), "security-configuration-repositories", "baseline").action, "unchanged", "only the declared repository is attached");
  // A FAILED attach (a feature GitHub cannot enable there) is never a success: the plan refuses it loudly, naming it.
  fake.objects.set(`/repos/${ORG}/failing`, { name: "failing" });
  fake.failSecurityAttach(ORG, "failing");
  const withFailing = object("security-configuration-repositories", "baseline", { repositories: [REPO, "failing"].sort(), default_for_new_repos: "none" }, { kind: "org" });
  const failedOutcome = await forgeApply(contextOf(fake), [security, withFailing], []);
  assert.equal(failedOutcome.verified, false, "a failed attach does not verify");
  const refused = entry(await forgePlan(contextOf(fake), [security, withFailing], []), "security-configuration-repositories", "baseline");
  assert.equal(refused.code, "forge_security_attach_failed");
  assert.match(refused.message ?? "", /failing/u);
});

test("an issue field's update sends each existing option's id (an option sent without it is a new option, and every issue's value would be wiped); options compare without ids", async () => {
  const fake = fakeGithub();
  fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
  fake.collection(`/orgs/${ORG}/issue-fields`, [{ id: 7, name: "Severity", data_type: "single_select", visibility: "organization_members_only", description: "How bad it is (P0 worst)", options: [{ id: 71, name: "P0", color: "gray", priority: 1 }, { id: 72, name: "P1", color: "orange", priority: 2 }] }], "id");
  const declared = object("issue-field", "Severity", { name: "Severity", data_type: "single_select", visibility: "organization_members_only", description: "How bad it is (P0 worst)", options: [{ name: "P0", color: "red", priority: 1 }, { name: "P1", color: "orange", priority: 2 }, { name: "P2", color: "yellow", priority: 3 }] }, { kind: "org" });
  const context = contextOf(fake);
  const planned = entry(await forgePlan(context, [declared], []), "issue-field", "Severity");
  assert.equal(planned.action, "update");
  await forgeApply(context, [declared], []);
  const patch = fake.requests.find((request) => request.method === "PATCH" && request.path === `/orgs/${ORG}/issue-fields/7`);
  assert.deepEqual((patch?.body as { options: unknown[] }).options, [{ id: 71, name: "P0", color: "red", priority: 1 }, { id: 72, name: "P1", color: "orange", priority: 2 }, { name: "P2", color: "yellow", priority: 3 }]);
  assert.equal((patch?.body as Record<string, unknown>).data_type, undefined, "the data type is never sent on an update");
});

test("a team's members are data: a member added in the UI is drift that apply removes, and declaring a new member is a loosening", async () => {
  const fake = fakeGithub();
  fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
  fake.collection(`/orgs/${ORG}/teams`, [{ name: "reviewers", privacy: "closed", description: "The reviewer role" }], "name");
  const context = contextOf(fake);
  // Someone added in the UI (or the creator GitHub adds to a team made through the API).
  await context.client.rest({ method: "PUT", path: `/orgs/${ORG}/teams/reviewers/memberships/somebody`, body: { role: "member" } });
  const declared = object("team", "reviewers", { name: "reviewers", privacy: "closed", description: "The reviewer role", members: [] }, { kind: "org" });
  const drift = entry(await forgePlan(context, [declared], []), "team", "reviewers");
  assert.equal(drift.action, "update");
  assert.equal(drift.loosening, undefined, "removing a member is never a loosening");
  await forgeApply(context, [declared], []);
  assert.equal(entry(await forgePlan(context, [declared], []), "team", "reviewers").action, "unchanged", "the member was removed");
  assert.ok(fake.requests.some((request) => request.method === "DELETE" && request.path === `/orgs/${ORG}/teams/reviewers/memberships/somebody`));
  // Declaring a member grants access: a loosening, applied only with its acknowledgement.
  const widened = object("team", "reviewers", { name: "reviewers", privacy: "closed", description: "The reviewer role", members: ["newcomer"] }, { kind: "org" });
  assert.deepEqual(entry(await forgePlan(context, [widened], []), "team", "reviewers").loosening, ['members [] -> ["newcomer"]']);
});

test("a security configuration's two features read back as GitHub answers them (advanced_security only, the per-feature fields null): the declared features match, and a change of either is drift", async () => {
  const fake = fakeGithub();
  fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
  const declared = { name: "baseline", code_security: "disabled", secret_protection: "enabled", secret_scanning: "enabled" };
  // GitHub's read: advanced_security "secret_protection" (Secret Protection on, Code Security off); code_security and secret_protection null.
  fake.collection(`/orgs/${ORG}/code-security/configurations`, [{ id: 31, name: "baseline", advanced_security: "secret_protection", code_security: null, secret_protection: null, secret_scanning: "enabled" }], "id");
  const object_ = object("security-configuration", "baseline", declared, { kind: "org" });
  assert.equal(entry(await forgePlan(contextOf(fake), [object_], []), "security-configuration", "baseline").action, "unchanged");
  // GitHub reading both features enabled: Code Security differs from the declaration.
  const both = fakeGithub();
  both.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
  both.collection(`/orgs/${ORG}/code-security/configurations`, [{ id: 31, name: "baseline", advanced_security: "enabled", code_security: null, secret_protection: null, secret_scanning: "enabled" }], "id");
  assert.deepEqual(entry(await forgePlan(contextOf(both), [object_], []), "security-configuration", "baseline").differences, ["/code_security"]);
  // Every direction is drift, for each feature. A feature GitHub reads OFF while declared ON is a tightening to apply; one
  // read ON while declared OFF is drift too (and turning it off would be the loosening, judged by the strictness order).
  for (const [advanced, declaredFeatures, differing] of [
    ["disabled", { code_security: "disabled", secret_protection: "enabled" }, ["/secret_protection"]],
    ["secret_protection", { code_security: "disabled", secret_protection: "disabled" }, ["/secret_protection"]],
    ["code_security", { code_security: "disabled", secret_protection: "enabled" }, ["/code_security", "/secret_protection"]],
    ["disabled", { code_security: "enabled", secret_protection: "disabled" }, ["/code_security"]],
  ] as const) {
    const live = fakeGithub();
    live.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
    live.collection(`/orgs/${ORG}/code-security/configurations`, [{ id: 31, name: "baseline", advanced_security: advanced, code_security: null, secret_protection: null, secret_scanning: "enabled" }], "id");
    const planned = entry(await forgePlan(contextOf(live), [object("security-configuration", "baseline", { ...declared, ...declaredFeatures }, { kind: "org" })], []), "security-configuration", "baseline");
    assert.equal(planned.action, "update", `${advanced} vs ${JSON.stringify(declaredFeatures)}`);
    assert.deepEqual([...(planned.differences ?? [])].sort(), differing, `${advanced} vs ${JSON.stringify(declaredFeatures)}`);
    // Declared on, read off: a tightening, never a loosening.
    if (advanced === "disabled" && declaredFeatures.secret_protection === "enabled") assert.equal(planned.loosening, undefined, "turning Secret Protection on is a tightening");
  }
});

type ProjectOptionFixture = { id?: string; name: string; color: string; description: string };
type ProjectFieldFixture = { id: string; name: string; dataType: string; options?: ProjectOptionFixture[] };
type ProjectItemFixture = { id: string; values: Record<string, string | null>; note: string; isArchived?: boolean; type?: string; content?: Record<string, unknown> | null; fieldValues?: (Record<string, unknown> | null)[] };
type ProjectStateFixture = { id: string; title: string; public: boolean; created: boolean; fields: ProjectFieldFixture[]; items: ProjectItemFixture[]; views: { id: string; name: string }[] };
type ProjectReadFixture = {
  kind: "discovery" | "fields" | "items" | "values"; first: number; after: string | null; projectId?: string; itemId?: string;
  query: string; variables: Record<string, unknown>; connection: Record<string, unknown>; data: Record<string, unknown>;
};

/** One Project protocol fixture: real connection slices and native-node lookup; omitting an old option ID clears its stored item values. */
function projectGithub(fake: FakeGithub, initial: "missing" | "populated" | "empty" = "missing") {
  const builtIn = [["Title", "TITLE"], ["Assignees", "ASSIGNEES"], ["Labels", "LABELS"], ["Linked pull requests", "LINKED_PULL_REQUESTS"], ["Milestone", "MILESTONE"], ["Repository", "REPOSITORY"], ["Reviewers", "REVIEWERS"], ["Parent issue", "PARENT_ISSUE"], ["Sub-issues progress", "SUB_ISSUES_PROGRESS"]]
    .map(([name, dataType], index) => ({ id: `F_builtin_${String(index)}`, name: name!, dataType: dataType! }));
  const project: ProjectStateFixture = {
    id: "PVT_1", title: initial === "missing" ? "" : "Bridlewise", public: initial !== "missing", created: initial !== "missing",
    fields: [...builtIn, { id: "F_status", name: "Status", dataType: "SINGLE_SELECT", options: [{ id: "O_todo", name: "Todo", color: "BLUE", description: "Preserved status presentation" }] }],
    items: [], views: [{ id: "PVTV_manual", name: "Manual history" }],
  };
  if (initial !== "missing") {
    project.fields.push(
      { id: "F_severity", name: "Severity", dataType: "SINGLE_SELECT", options: [{ id: "O_p0", name: "P0", color: "RED", description: "Preserved severity presentation" }] },
      { id: "F_manual", name: "Historical notes", dataType: "TEXT" },
    );
  }
  if (initial === "populated") project.items.push(
    { id: "PVTI_managed", values: { F_status: "O_todo", F_severity: "O_p0", F_manual: "Retained manual note" }, note: "Tracked work" },
    { id: "PVTI_manual", values: { F_status: "O_todo", F_severity: "O_p0", F_manual: "Keep this historical item" }, note: "Unmanaged history" },
  );
  const projects = [project];
  const controls: {
    ignoreExistingOptionIds: boolean; changeIdentityAfterFirstRead: boolean; omitItemCount: boolean;
    itemCountOverride?: unknown; hideCreatedProject: boolean; createResponseId?: string;
    discoveryPageSize: number; fieldsPageSize: number; itemsPageSize: number; valuesPageSize: number;
    afterCreate?: (created: ProjectStateFixture) => void; onRead?: (read: ProjectReadFixture) => void;
  } = { ignoreExistingOptionIds: false, changeIdentityAfterFirstRead: false, omitItemCount: false, hideCreatedProject: false, discoveryPageSize: 100, fieldsPageSize: 100, itemsPageSize: 100, valuesPageSize: 100 };
  let nextOption = 0, discoveryReads = 0, nodeReads = 0;
  const itemScopes: { archivedStates: string[]; query: string }[] = [];
  const reads: ProjectReadFixture[] = [];
  const writes: { query: string; variables: Record<string, unknown> }[] = [];
  fake.route("POST", /^\/graphql$/u, (request) => {
    const { query, variables } = request.body as { query: string; variables: Record<string, unknown> };
    const invalid = (message: string) => ({ status: 200, body: { errors: [{ type: "UNPROCESSABLE", message }] } });
    if (/^\s*query\b/u.test(query)) {
      const argumentsOf = (name: string) => new RegExp(`\\b${name}\\s*\\(([^)]*)\\)`, "u").exec(query)?.[1];
      // Only the literal/variable argument syntax used by the owned Project queries is supported; this is not a GraphQL parser.
      const unsupportedArgument = Symbol("unsupported Project argument");
      const scalarSelected = (selection: string | undefined, key: string) => new RegExp(`\\b${key}\\b`, "u").test(selection ?? "");
      const argument = (args: string, name: string): unknown => {
        const occurrences = [...args.matchAll(new RegExp(`(?:^|[\\s,])${name}\\s*:`, "gu"))].length;
        if (occurrences === 0) return null;
        if (occurrences !== 1) return unsupportedArgument;
        const token = new RegExp(`(?:^|[\\s,])${name}\\s*:\\s*(\\$[A-Za-z_]\\w*|null|[0-9]+|"[^"]*")(?=\\s*(?:,|$)|\\s+[A-Za-z_]\\w*\\s*:)`, "u").exec(args)?.[1];
        if (token === undefined) return unsupportedArgument;
        if (token === "null") return null;
        if (token.startsWith("$")) return variables[token.slice(1)] === undefined ? unsupportedArgument : variables[token.slice(1)];
        return token.startsWith('"') ? token.slice(1, -1) : Number(token);
      };
      const page = (name: string, prefix: string, nodes: readonly unknown[], cap: number) => {
        const args = argumentsOf(name);
        if (args === undefined) return undefined;
        const first = argument(args, "first"), after = argument(args, "after");
        if (typeof first !== "number" || !Number.isInteger(first) || first < 1 || first > 100 || (after !== null && typeof after !== "string")) return undefined;
        if (after !== null && (!after.startsWith(prefix) || !/^[0-9]+$/u.test(after.slice(prefix.length)))) return undefined;
        const offset = after === null ? 0 : Number(after.slice(prefix.length));
        if (!Number.isSafeInteger(offset) || offset > nodes.length) return undefined;
        const selected = nodes.slice(offset, offset + Math.min(first, cap));
        const end = offset + selected.length;
        const infoSelection = /\bpageInfo\s*\{([^{}]*)\}/u.exec(query)?.[1];
        const pageInfo = {
          ...(scalarSelected(infoSelection, "hasNextPage") ? { hasNextPage: end < nodes.length } : {}),
          ...(scalarSelected(infoSelection, "endCursor") ? { endCursor: selected.length === 0 ? null : `${prefix}${String(end)}` } : {}),
        };
        return { first, after, connection: { nodes: structuredClone(selected), ...(infoSelection === undefined ? {} : { pageInfo }) } as Record<string, unknown> };
      };
      // GitHub defaults to NOT_ARCHIVED; an ARCHIVED-only query must likewise exclude active items.
      const itemArguments = argumentsOf("items");
      const includesItems = itemArguments !== undefined || /\bitems\s*\{/u.test(query);
      const statesArgument = itemArguments === undefined ? null : /\barchivedStates\s*:\s*\[([^\]]*)\]/u.exec(itemArguments);
      const archivedStates = statesArgument === null ? ["NOT_ARCHIVED"] : statesArgument[1]!.split(/[\s,]+/u).filter(Boolean);
      const filterArgument = itemArguments === undefined ? null : /\bquery\s*:\s*"([^"]*)"/u.exec(itemArguments);
      const literalScope = (itemArguments === undefined || !/\barchivedStates\s*:/u.test(itemArguments) || statesArgument !== null)
        && archivedStates.every((state) => state === "ARCHIVED" || state === "NOT_ARCHIVED")
        && (itemArguments === undefined || !/\bquery\s*:/u.test(itemArguments) || filterArgument !== null)
        && (filterArgument === null || filterArgument[1] === "");
      if (!literalScope) return invalid("Project fixture requires literal item states and an unfiltered count");
      if (includesItems) itemScopes.push({ archivedStates: [...archivedStates], query: filterArgument?.[1] ?? "" });
      const commonSelection = /\.\.\.\s+on\s+ProjectV2FieldCommon\s*\{([^{}]*)\}/u.exec(query)?.[1] ?? "";
      const optionSelection = /\boptions\s*\{([^{}]*)\}/u.exec(query)?.[1];
      const selectedFields = (candidate: ProjectStateFixture) => candidate.fields.map((field) => ({
        ...Object.fromEntries(Object.entries(field).filter(([key]) => key !== "options" && scalarSelected(commonSelection, key))),
        ...(optionSelection === undefined || field.options === undefined ? {} : { options: field.options.map((option) => Object.fromEntries(Object.entries(option).filter(([key]) => scalarSelected(optionSelection, key)))) }),
      }));
      const visible = projects.filter((candidate) => candidate.created && !(controls.hideCreatedProject && candidate === project));
      const organizationSelection = /\borganization\s*\([^)]*\)\s*\{([^{}]*)/u.exec(query)?.[1];
      const organization = { ...(scalarSelected(organizationSelection, "id") ? { id: "O_1" } : {}), ...(scalarSelected(organizationSelection, "__typename") ? { __typename: "Organization" } : {}) };
      const identitySelection = /\.\.\.\s+on\s+ProjectV2\s*\{([^{}]*)/u.exec(query)?.[1] ?? /\bnodes\s*\{([^{}]*)/u.exec(query)?.[1];
      const itemSelection = /\bitems\s*(?:\([^)]*\))?\s*\{([^{}]*)\}/u.exec(query)?.[1];
      const rawProject = (candidate: ProjectStateFixture) => {
        const selectedStates = new Set(archivedStates);
        const count = candidate.items.filter((item) => selectedStates.has(item.isArchived === true ? "ARCHIVED" : "NOT_ARCHIVED")).length;
        const itemCount = Object.hasOwn(controls, "itemCountOverride") ? controls.itemCountOverride : count;
        return {
          ...Object.fromEntries(Object.entries({ id: candidate.id, title: candidate.title, public: candidate.public }).filter(([key]) => scalarSelected(identitySelection, key))),
          ...(/\b__typename\b/u.test(query) ? { __typename: "ProjectV2" } : {}),
          ...(/\bowner\s*\{[^{}]*\bid\b/u.test(query) ? { owner: { id: "O_1" } } : {}),
          ...(!includesItems ? {} : { items: {
            ...(controls.omitItemCount || !scalarSelected(itemSelection, "totalCount") ? {} : { totalCount: itemCount }),
            ...(scalarSelected(itemSelection, "__typename") ? { __typename: "ProjectV2ItemConnection" } : {}),
          } }),
        };
      };
      // Project observer selections only: nested braces are sliced, not parsed as a second GraphQL implementation.
      const block = (pattern: RegExp, source = query): string | undefined => {
        const match = pattern.exec(source);
        if (match === null) return undefined;
        const start = match.index + match[0].lastIndexOf("{") + 1;
        let depth = 1;
        for (let index = start; index < source.length; index++) {
          if (source[index] === "{") depth++;
          if (source[index] === "}" && --depth === 0) return source.slice(start, index);
        }
        return undefined;
      };
      const child = (name: string, source: string | undefined) => source === undefined ? undefined : block(new RegExp(`\\b${name}\\s*(?:\\([^)]*\\))?\\s*\\{`, "u"), source);
      const fragment = (name: string, source: string | undefined) => source === undefined ? undefined : block(new RegExp(`\\.\\.\\.\\s+on\\s+${name}\\s*\\{`, "u"), source);
      const direct = (source: string | undefined) => {
        let depth = 0, selected = "";
        for (const character of source ?? "") {
          if (character === "{") depth++;
          else if (character === "}") depth--;
          else if (depth === 0) selected += character;
        }
        return selected;
      };
      const selectedScalars = (raw: Record<string, unknown>, selection: string | undefined) => Object.fromEntries(Object.entries(raw)
        .filter(([key, value]) => (value === null || typeof value !== "object") && scalarSelected(direct(selection), key)));
      const observerProject = (candidate: ProjectStateFixture, selection: string | undefined) => ({
        ...selectedScalars({ __typename: "ProjectV2", id: candidate.id, title: candidate.title, public: candidate.public }, selection),
        ...(child("owner", selection) === undefined ? {} : { owner: selectedScalars({ id: "O_1" }, child("owner", selection)) }),
      });
      const observerContent = (raw: Record<string, unknown> | null, selection: string | undefined): Record<string, unknown> | null => {
        if (raw === null) return null;
        const selected = `${direct(selection)} ${fragment(String(raw.__typename), selection) ?? ""}`;
        const repository = raw.repository as Record<string, unknown> | undefined;
        return { ...selectedScalars(raw, selected), ...(repository === undefined || child("repository", selected) === undefined ? {} : { repository: selectedScalars(repository, child("repository", selected)) }) };
      };
      const observerItem = (item: ProjectItemFixture, selection: string | undefined) => ({
        ...selectedScalars({ __typename: "ProjectV2Item", id: item.id, type: item.type ?? "ISSUE", isArchived: item.isArchived === true }, selection),
        ...(child("content", selection) === undefined ? {} : { content: observerContent(item.content ?? null, child("content", selection)) }),
      });
      const observerValue = (raw: Record<string, unknown> | null, selection: string | undefined) => {
        if (raw === null) return null;
        const common = ["ProjectV2ItemFieldTextValue", "ProjectV2ItemFieldNumberValue", "ProjectV2ItemFieldDateValue", "ProjectV2ItemFieldSingleSelectValue", "ProjectV2ItemFieldIterationValue", "ProjectV2ItemFieldMultiSelectValue"].includes(String(raw.__typename))
          ? fragment("ProjectV2ItemFieldValueCommon", selection) : undefined;
        const selected = `${direct(selection)} ${common ?? ""} ${fragment(String(raw.__typename), selection) ?? ""}`;
        const field = raw.field as Record<string, unknown> | undefined;
        const fieldSelection = child("field", selected);
        return { ...selectedScalars(raw, selected), ...(field === undefined || fieldSelection === undefined ? {} : { field: selectedScalars(field, `${direct(fieldSelection)} ${fragment("ProjectV2FieldCommon", fieldSelection) ?? ""}`) }) };
      };
      if (/\bquery\s+ProjectItems\b/u.test(query)) {
        const projectId = variables.projectId;
        if (typeof projectId !== "string") return invalid("Project items require a native Project ID");
        const candidate = visible.find((item) => item.id === projectId);
        const selectedStates = new Set(archivedStates);
        const selection = fragment("ProjectV2", child("node", query));
        const itemSelection = child("nodes", child("items", selection));
        const nodes = (candidate?.items ?? []).filter((item) => selectedStates.has(item.isArchived === true ? "ARCHIVED" : "NOT_ARCHIVED"))
          .map((item) => observerItem(item, itemSelection));
        const found = page("items", `items:${projectId}:`, nodes, controls.itemsPageSize);
        if (found === undefined) return invalid("Unsupported Project items arguments or cursor");
        if (itemSelection === undefined) delete found.connection.nodes;
        const data: Record<string, unknown> = { organization, node: candidate === undefined ? null : {
          ...observerProject(candidate, `${direct(child("node", query))} ${selection ?? ""}`),
          ...(child("items", selection) === undefined ? {} : { items: found.connection }),
        } };
        const read: ProjectReadFixture = { kind: "items", ...found, projectId, query, variables: structuredClone(variables), data };
        reads.push(read); controls.onRead?.(read);
        return { status: 200, body: { data } };
      }
      if (/\bquery\s+ProjectItemValues\b/u.test(query)) {
        const itemId = variables.itemId;
        if (typeof itemId !== "string") return invalid("Project values require a native item ID");
        const candidate = visible.find((item) => item.items.some((entry) => entry.id === itemId));
        const item = candidate?.items.find((entry) => entry.id === itemId);
        const projectId = candidate?.id;
        const selection = fragment("ProjectV2Item", child("node", query));
        const valueSelection = child("nodes", child("fieldValues", selection));
        const found = page("fieldValues", `values:${projectId ?? "missing"}:${itemId}:`, (item?.fieldValues ?? []).map((value) => observerValue(value, valueSelection)), controls.valuesPageSize);
        if (found === undefined) return invalid("Unsupported Project field-values arguments or cursor");
        if (valueSelection === undefined) delete found.connection.nodes;
        const data: Record<string, unknown> = { organization, node: item === undefined || candidate === undefined ? null : {
          ...observerItem(item, `${direct(child("node", query))} ${selection ?? ""}`),
          ...(child("project", selection) === undefined ? {} : { project: observerProject(candidate, child("project", selection)) }),
          ...(child("fieldValues", selection) === undefined ? {} : { fieldValues: found.connection }),
        } };
        const read: ProjectReadFixture = { kind: "values", ...found, ...(projectId === undefined ? {} : { projectId }), itemId, query, variables: structuredClone(variables), data };
        reads.push(read); controls.onRead?.(read);
        return { status: 200, body: { data } };
      }
      const discoveryArguments = argumentsOf("projectsV2");
      if (discoveryArguments !== undefined) {
        discoveryReads += 1;
        if (controls.changeIdentityAfterFirstRead && nodeReads === 0 && discoveryReads === 2) project.id = "PVT_replaced";
        const fuzzy = argument(discoveryArguments, "query");
        if (fuzzy === unsupportedArgument) return invalid("Unsupported Project discovery filter");
        const candidates = visible.filter((candidate) => typeof fuzzy !== "string" || candidate.title.includes(fuzzy)).map((candidate) => {
          const fields = page("fields", `fields:${candidate.id}:`, selectedFields(candidate), controls.fieldsPageSize);
          return { ...rawProject(candidate), ...(fields === undefined ? {} : { fields: fields.connection }) };
        });
        const found = page("projectsV2", "projects:", candidates, controls.discoveryPageSize);
        if (found === undefined) return invalid("Unsupported Project discovery arguments or cursor");
        const data: Record<string, unknown> = { organization: { ...organization, projectsV2: found.connection } };
        const read: ProjectReadFixture = { kind: "discovery", ...found, query, variables: structuredClone(variables), data };
        reads.push(read); controls.onRead?.(read);
        return { status: 200, body: { data } };
      }
      const nodeArguments = argumentsOf("node");
      if (nodeArguments !== undefined) {
        nodeReads += 1;
        if (controls.changeIdentityAfterFirstRead && nodeReads === 2) project.id = "PVT_replaced";
        const projectId = argument(nodeArguments, "id");
        if (typeof projectId !== "string") return invalid("Project node requires a native string ID");
        const candidate = visible.find((item) => item.id === projectId);
        const fields = page("fields", `fields:${projectId}:`, candidate === undefined ? [] : selectedFields(candidate), controls.fieldsPageSize);
        if (fields === undefined) return invalid("Unsupported Project fields arguments or cursor");
        const data: Record<string, unknown> = { organization, node: candidate === undefined ? null : { ...rawProject(candidate), fields: fields.connection } };
        const read: ProjectReadFixture = { kind: "fields", ...fields, projectId, query, variables: structuredClone(variables), data };
        reads.push(read); controls.onRead?.(read);
        return { status: 200, body: { data } };
      }
      return invalid("Unexpected Project read query");
    }
    writes.push({ query, variables: structuredClone(variables) });
    if (query.includes("createProjectV2(")) {
      project.created = true; project.title = String(variables.title);
      const createdId = controls.createResponseId ?? project.id;
      controls.afterCreate?.(project);
      return { status: 200, body: { data: { createProjectV2: { projectV2: { id: createdId } } } } };
    }
    if (query.includes("updateProjectV2(")) {
      const target = projects.find((candidate) => candidate.id === variables.projectId);
      if (target === undefined) return invalid("Unknown Project mutation target");
      target.public = variables.public === true;
      return { status: 200, body: { data: { updateProjectV2: { projectV2: { id: target.id } } } } };
    }
    const given = variables.options as readonly Readonly<{ id?: string; name: string; color: string; description: string }>[] | null;
    if (query.includes("updateProjectV2Field(")) {
      const target = projects.find((candidate) => candidate.fields.some((field) => field.id === variables.fieldId));
      const field = target?.fields.find((candidate) => candidate.id === variables.fieldId);
      if (field === undefined || target === undefined) return invalid("Unknown field");
      const options = given?.map((option) => ({
        id: controls.ignoreExistingOptionIds || option.id === undefined ? `O_generated_${String(++nextOption)}` : option.id,
        name: option.name, color: option.color, description: option.description,
      }));
      if (options === undefined) delete field.options; else field.options = options;
      const retained = new Set(options?.map((option) => option.id) ?? []);
      for (const item of target.items) if (item.values[field.id] !== undefined && item.values[field.id] !== null && !retained.has(item.values[field.id]!)) item.values[field.id] = null;
      return { status: 200, body: { data: { updateProjectV2Field: { projectV2Field: { id: field.id } } } } };
    }
    if (query.includes("createProjectV2Field(")) {
      const target = projects.find((candidate) => candidate.id === variables.projectId);
      if (target === undefined) return invalid("Unknown Project field target");
      const options = given?.map((option) => ({ id: `O_generated_${String(++nextOption)}`, name: option.name, color: option.color, description: option.description }));
      const field = { id: `F_${String(target.fields.length)}`, name: String(variables.name), dataType: String(variables.dataType), ...(options === undefined ? {} : { options }) };
      target.fields.push(field);
      return { status: 200, body: { data: { createProjectV2Field: { projectV2Field: { id: field.id } } } } };
    }
    return invalid("Unexpected Project mutation");
  });
  return { project, projects, controls, reads, writes, itemScopes };
}

function projectDeclaration(publicVisibility = true) {
  return object("project", "Bridlewise", {
    title: "Bridlewise", public: publicVisibility, status: ["Todo", "Doing", "Done"],
    fields: [{ name: "Severity", dataType: "SINGLE_SELECT", options: ["P0", "P1"] }],
  }, { kind: "org" });
}

function projectSafetyFailure(error: unknown): boolean {
  if (isForgeError(error, "forge_declaration_invalid", "github_response_invalid")) return true;
  return isForgeError(error, "forge_plan_incomplete") && Array.isArray(error.facts.refused) && error.facts.refused.length > 0
    && error.facts.refused.every((refusal) => typeof refusal === "string" && /:(?:forge_declaration_invalid|github_response_invalid)$/u.test(refusal));
}

async function assertProjectPrewriteRefusal(mutate: (fixture: ReturnType<typeof projectGithub>) => void, initial: "populated" | "empty" = "populated", declared = projectDeclaration(false)) {
  const fake = fakeGithub();
  const fixture = projectGithub(fake, initial);
  mutate(fixture);
  const before = structuredClone(fixture.project);
  await assert.rejects(forgeApply(contextOf(fake), [declared], []), projectSafetyFailure);
  assert.deepEqual(fixture.writes, [], "every field and visibility mutation waits for the complete preflight");
  assert.equal(fixture.project.public, before.public);
  assert.equal(fixture.project.title, before.title);
  assert.deepEqual(fixture.project.fields, before.fields);
  assert.deepEqual(fixture.project.items, before.items);
  assert.deepEqual(fixture.project.views, before.views);
}

test("Project option updates preserve populated Status and Severity values, presentation and unmanaged progress; the second apply writes nothing", async () => {
  const fake = fakeGithub();
  const fixture = projectGithub(fake, "populated");
  const before = structuredClone(fixture.project);
  const outcome = await forgeApply(contextOf(fake), [projectDeclaration()], []);
  assert.equal(outcome.verified, true);
  assert.deepEqual(fixture.project.items, before.items, "the provider clears these assignments if the update omits their existing option IDs");
  assert.deepEqual(fixture.project.views, before.views);
  assert.deepEqual(fixture.project.fields.filter((field) => field.dataType !== "SINGLE_SELECT"), before.fields.filter((field) => field.dataType !== "SINGLE_SELECT"));
  for (const name of ["Status", "Severity"]) {
    const earlier = before.fields.find((field) => field.name === name)!.options![0]!;
    const later = fixture.project.fields.find((field) => field.name === name)!.options!.find((option) => option.name === earlier.name)!;
    assert.deepEqual(later, earlier, `${name}'s existing identity, color and description survive`);
    const sent = fixture.writes.find((write) => write.query.includes("updateProjectV2Field(") && write.variables.fieldId === before.fields.find((field) => field.name === name)!.id)!;
    assert.ok((sent.variables.options as { id?: string }[]).some((option) => option.id === earlier.id));
  }
  const newOption = fixture.project.fields.find((field) => field.name === "Status")!.options!.find((option) => option.name === "Doing")!;
  assert.equal(newOption.color, "GRAY");
  assert.equal(newOption.description, "");
  const count = fixture.writes.length;
  assert.equal((await forgeApply(contextOf(fake), [projectDeclaration()], [])).verified, true);
  assert.equal(fixture.writes.length, count, "unchanged options make no write, including no replacement ID allocation");
});

test("a manual option in a later Project field refuses before earlier Status or visibility writes", async () => {
  await assertProjectPrewriteRefusal(({ project }) => project.fields.find((field) => field.name === "Severity")!.options!.push({ id: "O_manual", name: "Manual priority", color: "PINK", description: "Keep unmanaged progress" }));
});

test("a Project option with a missing ID refuses before every mutation", async () => {
  await assertProjectPrewriteRefusal(({ project }) => { delete project.fields.find((field) => field.name === "Status")!.options![0]!.id; });
});

test("duplicate Project option names refuse before every mutation", async () => {
  await assertProjectPrewriteRefusal(({ project }) => { const options = project.fields.find((field) => field.name === "Status")!.options!; options.push({ ...options[0]!, id: "O_duplicate_name" }); });
});

test("duplicate Project option IDs refuse before every mutation", async () => {
  await assertProjectPrewriteRefusal(({ project }) => { const options = project.fields.find((field) => field.name === "Status")!.options!; options.push({ ...options[0]!, name: "Doing" }); });
});

test("a missing Project field ID refuses before every mutation", async () => {
  await assertProjectPrewriteRefusal(({ project }) => { project.fields.find((field) => field.name === "Status")!.id = ""; });
});

test("ambiguous Project field names refuse before every mutation", async () => {
  await assertProjectPrewriteRefusal(({ project }) => { const severity = project.fields.find((field) => field.name === "Severity")!; project.fields.push({ ...structuredClone(severity), id: "F_duplicate_severity" }); });
});

test("a missing Project ID refuses before every mutation", async () => {
  await assertProjectPrewriteRefusal(({ project }) => { project.id = ""; });
});

test("a Project replaced between planning and preflight refuses before every mutation", async () => {
  await assertProjectPrewriteRefusal(({ controls }) => { controls.changeIdentityAfterFirstRead = true; });
});

test("an existing empty Project cannot discard manual options using the fresh-create exception", async () => {
  const declared = projectDeclaration(false);
  await assertProjectPrewriteRefusal(() => undefined, "empty", { ...declared, desired: { ...(declared.desired as Record<string, unknown>), status: ["Doing", "Done"] } });
});

test("Project option IDs changed by the API fail readback even when every requested name converges", async () => {
  const fake = fakeGithub();
  const fixture = projectGithub(fake, "populated");
  fixture.controls.ignoreExistingOptionIds = true;
  await assert.rejects(forgeApply(contextOf(fake), [projectDeclaration()], []), projectSafetyFailure);
  assert.ok(fixture.writes.some((write) => write.query.includes("updateProjectV2Field(")), "this is an actual post-write identity failure, not a preflight refusal");
});

test("a genuinely created and still-empty Project may initialize GitHub's default Status options", async () => {
  const fake = fakeGithub();
  const fixture = projectGithub(fake);
  const declared = projectDeclaration(false);
  const desired = { ...(declared.desired as Record<string, unknown>), status: ["Intake", "Ready"] };
  assert.equal((await forgeApply(contextOf(fake), [{ ...declared, desired }], [])).verified, true);
  assert.deepEqual(fixture.project.fields.find((field) => field.name === "Status")!.options!.map((option) => option.name), ["Intake", "Ready"]);
  assert.deepEqual(fixture.project.items, []);
  assert.ok(fixture.itemScopes.length > 0);
  for (const scope of fixture.itemScopes) {
    assert.deepEqual([...new Set(scope.archivedStates)].sort(), ["ARCHIVED", "NOT_ARCHIVED"], "the empty-population proof requests both states, not just whichever one happens to be empty");
    assert.equal(scope.query, "", "a filtered zero cannot authorize initialization");
  }
  assert.equal(fixture.project.fields.filter((field) => field.id.startsWith("F_builtin_")).length, 9);
});

test("a new item before Project initialization keeps its default option and refuses later writes", async () => {
  const fake = fakeGithub();
  const fixture = projectGithub(fake);
  fixture.controls.afterCreate = (project) => { project.items.push({ id: "PVTI_raced", values: { F_status: "O_todo" }, note: "Added after creation" }); };
  const declared = projectDeclaration(false);
  const desired = { ...(declared.desired as Record<string, unknown>), status: ["Intake", "Ready"] };
  await assert.rejects(forgeApply(contextOf(fake), [{ ...declared, desired }], []), projectSafetyFailure);
  assert.equal(fixture.writes.length, 1, "only the genuinely completed board creation may have happened");
  assert.ok(fixture.writes[0]!.query.includes("createProjectV2("));
  assert.equal(fixture.project.items[0]!.values.F_status, "O_todo");
  assert.equal(fixture.project.fields.find((field) => field.name === "Status")!.options![0]!.id, "O_todo");
});

test("a new Project without a fresh item count cannot initialize its default options", async () => {
  const fake = fakeGithub();
  const fixture = projectGithub(fake);
  fixture.controls.omitItemCount = true;
  const declared = projectDeclaration(false);
  const desired = { ...(declared.desired as Record<string, unknown>), status: ["Intake", "Ready"] };
  await assert.rejects(forgeApply(contextOf(fake), [{ ...declared, desired }], []), projectSafetyFailure);
  assert.equal(fixture.writes.length, 1, "creation alone does not prove that the current board is still empty");
  assert.ok(fixture.writes[0]!.query.includes("createProjectV2("));
  assert.equal(fixture.project.fields.find((field) => field.name === "Status")!.options![0]!.id, "O_todo");
});

test("the fresh-create exception cannot initialize another Project that replaced the created ID", async () => {
  const fake = fakeGithub();
  const fixture = projectGithub(fake);
  fixture.controls.afterCreate = (project) => { project.id = "PVT_replaced"; };
  const declared = projectDeclaration(false);
  const desired = { ...(declared.desired as Record<string, unknown>), status: ["Intake", "Ready"] };
  await assert.rejects(forgeApply(contextOf(fake), [{ ...declared, desired }], []), (error: unknown) => {
    assert.ok(isForgeError(error, "github_response_invalid"));
    assert.equal(error.facts.createdProjectId, "PVT_1", "the error names the real create response, never the board returned by the later mismatched read");
    assert.equal(error.facts.creationMayHaveOccurred, true);
    return true;
  });
  assert.equal(fixture.writes.length, 1, "a successful create response cannot authorize mutations on a different current board");
  assert.ok(fixture.writes[0]!.query.includes("createProjectV2("));
});

test("an archived item before Project initialization prevents default option replacement", async () => {
  const fake = fakeGithub();
  const fixture = projectGithub(fake);
  fixture.controls.afterCreate = (project) => { project.items.push({ id: "PVTI_archived", values: { F_status: "O_todo" }, note: "Archived history", isArchived: true }); };
  const declared = projectDeclaration(false);
  const desired = { ...(declared.desired as Record<string, unknown>), status: ["Intake", "Ready"] };
  await assert.rejects(forgeApply(contextOf(fake), [{ ...declared, desired }], []), projectSafetyFailure);
  assert.equal(fixture.writes.length, 1, "an active-items-only zero does not prove the board has no progress");
  assert.ok(fixture.writes[0]!.query.includes("createProjectV2("));
  assert.equal(fixture.project.items[0]!.values.F_status, "O_todo");
});

test("a missing created Project readback refuses initialization without deleting or recreating the board", async () => {
  const fake = fakeGithub();
  const fixture = projectGithub(fake);
  fixture.controls.afterCreate = () => { fixture.controls.hideCreatedProject = true; };
  const declared = projectDeclaration(false);
  await assert.rejects(forgeApply(contextOf(fake), [declared], []), projectSafetyFailure);
  assert.equal(fixture.writes.length, 1);
  assert.ok(fixture.writes[0]!.query.includes("createProjectV2("));
  assert.equal(fixture.project.created, true);
  assert.equal(fixture.project.fields.find((field) => field.name === "Status")!.options![0]!.id, "O_todo");
});

test("an invalid create response ID cannot authorize Project initialization", async () => {
  const fake = fakeGithub();
  const fixture = projectGithub(fake);
  fixture.controls.createResponseId = "";
  const declared = projectDeclaration(false);
  await assert.rejects(forgeApply(contextOf(fake), [declared], []), projectSafetyFailure);
  assert.equal(fixture.writes.length, 1);
  assert.ok(fixture.writes[0]!.query.includes("createProjectV2("));
  assert.equal(fixture.project.fields.find((field) => field.name === "Status")!.options![0]!.id, "O_todo");
});

async function assertCreatedProjectRefusesInvalidCount(count: unknown) {
  const fake = fakeGithub();
  const fixture = projectGithub(fake);
  fixture.controls.itemCountOverride = count;
  const declared = projectDeclaration(false);
  const desired = { ...(declared.desired as Record<string, unknown>), status: ["Intake", "Ready"] };
  await assert.rejects(forgeApply(contextOf(fake), [{ ...declared, desired }], []), projectSafetyFailure);
  assert.equal(fixture.writes.length, 1, "an invalid count grants no initialization authority after the native create");
  assert.ok(fixture.writes[0]!.query.includes("createProjectV2("));
  assert.equal(fixture.project.fields.find((field) => field.name === "Status")!.options![0]!.id, "O_todo");
}

test("a null Project population count is unavailable, never empty", async () => {
  await assertCreatedProjectRefusesInvalidCount(null);
});

test("a string zero Project population count cannot be coerced into an empty-board proof", async () => {
  await assertCreatedProjectRefusesInvalidCount("0");
});

test("a negative Project population count cannot authorize initialization", async () => {
  await assertCreatedProjectRefusesInvalidCount(-1);
});

test("an unmanaged field aliasing the managed Status ID refuses before any Project mutation", async () => {
  await assertProjectPrewriteRefusal(({ project }) => { project.fields.find((field) => field.name === "Historical notes")!.id = "F_status"; });
});

test("ordinary Project updates cannot forge fresh-create authority through body, found object or context flags", async () => {
  const fake = fakeGithub();
  const fixture = projectGithub(fake, "empty");
  const declared = projectDeclaration(false);
  const flags = { createdHere: true, freshlyCreated: true, fresh: true, allowOptionReplacement: true, createdProjectId: "PVT_1", creationMayHaveOccurred: true };
  const desired = { ...(declared.desired as Record<string, unknown>), ...flags, status: ["Doing", "Done"] };
  const context = { ...contextOf(fake), ...flags };
  const found = await KIND_ADAPTERS.project.read(context, declared);
  assert.ok(found !== undefined);
  const forged = { ...found, ...flags, live: { ...(found.live as Record<string, unknown>), ...flags } };
  const before = structuredClone(fixture.project);
  await assert.rejects(KIND_ADAPTERS.project.update(context, declared, desired, forged), projectSafetyFailure);
  assert.deepEqual(fixture.writes, []);
  assert.deepEqual(fixture.project, before);
});

test("a post-create Project read budget refusal retains its original code and facts plus the actual created ID", async () => {
  const fake = fakeGithub();
  const fixture = projectGithub(fake);
  const resetEpoch = Math.floor(Date.now() / 1000) + 600;
  const message = "API rate limit exceeded";
  const headers = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetEpoch) };
  const original = classifyGithubAnswer(403, new Headers(headers), JSON.stringify({ message }), "POST", "/graphql");
  fixture.controls.afterCreate = () => {
    fake.refuseNext({ method: "POST", path: /^\/graphql$/u }, { status: 403, message, headers });
  };
  const declared = projectDeclaration(false);
  await assert.rejects(forgeApply(contextOf(fake), [declared], []), (error: unknown) => {
    assert.ok(isForgeError(error, "github_rate_limited"));
    assert.equal(error.forgeClass, original.forgeClass);
    assert.equal(error.retryable, original.retryable);
    assert.equal(error.message, original.message, "the created-ID context must not replace the canonical original refusal");
    assert.deepEqual(Object.fromEntries(Object.keys(original.facts).map((key) => [key, error.facts[key]])), original.facts, "all canonical original budget facts survive");
    assert.equal(error.facts.createdProjectId, "PVT_1");
    assert.equal(error.facts.creationMayHaveOccurred, true);
    return true;
  });
  const operations = fake.requests.filter((request) => request.path === "/graphql").map((request) => (request.body as { query: string }).query);
  assert.equal(operations.filter((query) => /^\s*mutation\b/u.test(query)).length, 1, "the failed operation was a read, not an attempted initialization write");
  assert.match(operations.at(-1)!, /^\s*query\b/u);
  assert.equal(fixture.writes.length, 1);
  assert.ok(fixture.writes[0]!.query.includes("createProjectV2("));
  assert.equal(fixture.project.created, true, "a post-create refusal must not trigger deletion or another create");
  assert.equal(fixture.project.fields.find((field) => field.name === "Status")!.options![0]!.id, "O_todo");
});

/** Candidate metadata lives in the same provider fixture; only the selected native Project gets field reads. */
function addProjectCandidates(fixture: ReturnType<typeof projectGithub>, count: number, position: "before" | "after" = "before") {
  const offset = fixture.projects.length;
  const candidates = Array.from({ length: count }, (_, index) => ({
    id: `PVT_candidate_${String(offset + index)}`, title: `Bridlewise archive ${String(offset + index)}`, public: true, created: true,
    fields: [] as ProjectFieldFixture[], items: [] as ProjectItemFixture[], views: [] as { id: string; name: string }[],
  }));
  if (position === "before") fixture.projects.unshift(...candidates); else fixture.projects.push(...candidates);
  return candidates;
}

function padProjectFields(fixture: ReturnType<typeof projectGithub>, count: number) {
  const fields = Array.from({ length: count }, (_, index) => ({ id: `F_padding_${String(index)}`, name: `Historical field ${String(index)}`, dataType: "TEXT" }));
  const severity = fixture.project.fields.findIndex((field) => field.name === "Severity");
  fixture.project.fields.splice(severity < 0 ? fixture.project.fields.length : severity, 0, ...fields);
}

test("Project discovery finds the exact title beyond the old twenty-board prefix without fuzzy search or candidate-field reads", async () => {
  const fake = fakeGithub();
  const fixture = projectGithub(fake, "populated");
  addProjectCandidates(fixture, 23);
  fixture.controls.discoveryPageSize = 7;
  const found = await KIND_ADAPTERS.project.read({ ...contextOf(fake), maxPages: 4 }, projectDeclaration());
  assert.equal(found?.id, "PVT_1", "the old first:20 query sees only the similarly titled archive boards and falsely reports absence");
  const discovery = fixture.reads.filter((read) => read.kind === "discovery");
  assert.equal(discovery.length, 4, "the complete visible population is read even when a title match is encountered");
  assert.ok(discovery.every((read) => !/\bquery\s*:/u.test(/\bprojectsV2\s*\(([^)]*)\)/u.exec(read.query)![1]!)), "the provider's fuzzy title filter cannot prove exact-title absence or uniqueness");
  assert.ok(discovery.every((read) => !/\bfields\s*\(/u.test(read.query)), "discovery does not fetch nested fields for every candidate");
  assert.ok(fixture.reads.filter((read) => read.kind === "fields").every((read) => read.projectId === "PVT_1"));
  assert.deepEqual(fixture.writes, []);
});

test("a populated Project field beyond the old fifty-field prefix updates in place across independent cursors and converges without writes", async () => {
  const fake = fakeGithub();
  const fixture = projectGithub(fake, "populated");
  padProjectFields(fixture, 60);
  fixture.controls.fieldsPageSize = 17;
  const before = structuredClone(fixture.project);
  const context = { ...contextOf(fake), maxPages: 5 };
  const declared = projectDeclaration();
  const found = await KIND_ADAPTERS.project.read(context, declared);
  assert.ok((found?.live as { fields: { name: string }[] }).fields.some((field) => field.name === "Severity"), "the old first:50 query loses this existing field and would create a duplicate");
  assert.equal((await forgeApply(context, [declared], [])).verified, true, "maxPages bounds each connection rather than summing independent discovery and field pages");
  assert.equal(fixture.project.fields.filter((field) => field.name === "Severity").length, 1);
  assert.ok(!fixture.writes.some((write) => write.query.includes("createProjectV2Field(")));
  assert.deepEqual(fixture.project.items, before.items);
  assert.deepEqual(fixture.project.views, before.views);
  assert.deepEqual(fixture.project.fields.filter((field) => field.dataType !== "SINGLE_SELECT"), before.fields.filter((field) => field.dataType !== "SINGLE_SELECT"));
  for (const name of ["Status", "Severity"]) {
    const original = before.fields.find((field) => field.name === name)!;
    const current = fixture.project.fields.find((field) => field.name === name)!;
    assert.equal(current.id, original.id);
    assert.deepEqual(current.options!.find((option) => option.id === original.options![0]!.id), original.options![0]);
  }
  const pages = fixture.reads.filter((read) => read.kind === "fields");
  assert.ok(pages.some((read) => read.after !== null));
  assert.ok(pages.every((read) => read.after === null || read.after.startsWith("fields:PVT_1:")), "field cursors never inherit the discovery cursor");
  const count = fixture.writes.length;
  assert.equal((await forgeApply(context, [declared], [])).verified, true);
  assert.equal(fixture.writes.length, count);
});

test("the Project fixture rejects malformed argument tokens and never manufactures unselected safety identities or counts", async () => {
  const fake = fakeGithub();
  const fixture = projectGithub(fake, "empty");
  const context = contextOf(fake);
  assert.ok(await KIND_ADAPTERS.project.read(context, projectDeclaration()));
  const actual = fixture.reads.find((read) => read.kind === "fields")!;
  const withoutCount = actual.query.replace(/\btotalCount\b/u, "__typename");
  assert.notEqual(withoutCount, actual.query);
  const countAnswer = await context.client.graphql<{ node: { items: Record<string, unknown> } }>(withoutCount, actual.variables);
  assert.equal(countAnswer.node.items.__typename, "ProjectV2ItemConnection");
  assert.equal(Object.hasOwn(countAnswer.node.items, "totalCount"), false, "valid all-states item arguments cannot manufacture an unselected empty-population proof");
  const withoutOrganizationId = actual.query.replace(/\borganization\s*\(\s*login\s*:\s*\$login\s*\)\s*\{\s*id\s*\}/u, "organization(login: $login) { __typename }");
  assert.notEqual(withoutOrganizationId, actual.query);
  const organizationAnswer = await context.client.graphql<{ organization: Record<string, unknown> }>(withoutOrganizationId, actual.variables);
  assert.equal(organizationAnswer.organization.__typename, "Organization");
  assert.equal(Object.hasOwn(organizationAnswer.organization, "id"), false);
  const withoutProjectId = actual.query.replace(/(\.\.\.\s+on\s+ProjectV2\s*\{)\s*id\b/u, "$1");
  assert.notEqual(withoutProjectId, actual.query);
  const nodeAnswer = await context.client.graphql<{ node: Record<string, unknown> }>(withoutProjectId, actual.variables);
  assert.equal(Object.hasOwn(nodeAnswer.node, "id"), false);
  for (const query of [
    actual.query.replace(/\bfirst\s*:\s*100\b/u, "first: 100.5"),
    actual.query.replace(/\bfirst\s*:\s*100\b/u, "first: 100junk"),
    actual.query.replace(/\bafter\s*:\s*\$after\b/u, 'after: { cursor: "fields:PVT_1:1" }'),
    actual.query.replace(/\bafter\s*:\s*\$after\b/u, "after: $after, after: null"),
  ]) {
    assert.notEqual(query, actual.query);
    await assert.rejects(context.client.graphql(query, actual.variables), (error: unknown) => isForgeError(error, "github_validation_failed"));
  }
  // Nullable variables may be omitted in GraphQL generally; this narrow fixture requires the owned queries' explicit null initial cursor.
  const absentVariable = { ...actual.variables };
  delete absentVariable.after;
  await assert.rejects(context.client.graphql(actual.query, absentVariable), (error: unknown) => isForgeError(error, "github_validation_failed"));
  assert.deepEqual(fixture.writes, []);
});

test("a later-page exact-title duplicate or repeated native Project ID refuses before every mutation", async () => {
  for (const duplicate of ["title", "id"] as const) {
    await assertProjectPrewriteRefusal((fixture) => {
      fixture.controls.discoveryPageSize = 1;
      const candidate = addProjectCandidates(fixture, 1, "after")[0]!;
      if (duplicate === "title") candidate.title = fixture.project.title; else candidate.id = fixture.project.id;
    });
  }
});

test("malformed discovery populations and owner identities are refusals rather than absence", async () => {
  const cases: ((read: ProjectReadFixture) => void)[] = [
    (read) => { read.data.organization = null; },
    (read) => { (read.data.organization as Record<string, unknown>).id = ""; },
    (read) => { (read.data.organization as Record<string, unknown>).projectsV2 = null; },
    (read) => { read.connection.nodes = null; },
    (read) => { read.connection.nodes = [null]; },
    (read) => { read.connection.nodes = [17]; },
    (read) => { (read.connection.nodes as Record<string, unknown>[])[0]!.id = ""; },
    (read) => { (read.connection.nodes as Record<string, unknown>[])[0]!.title = null; },
    (read) => { (read.connection.nodes as Record<string, unknown>[])[0]!.public = "true"; },
    (read) => { (read.connection.nodes as Record<string, unknown>[])[0]!.owner = null; },
    (read) => { (read.connection.nodes as Record<string, unknown>[])[0]!.owner = { id: "O_foreign" }; },
  ];
  for (const corrupt of cases) await assertProjectPrewriteRefusal((fixture) => {
    fixture.controls.onRead = (read) => { if (read.kind === "discovery") corrupt(read); };
  });
  await assertProjectPrewriteRefusal((fixture) => {
    fixture.controls.discoveryPageSize = 1;
    addProjectCandidates(fixture, 1, "after");
    fixture.controls.onRead = (read) => {
      if (read.kind === "discovery" && read.after !== null) {
        (read.data.organization as Record<string, unknown>).id = "O_changed";
        (read.connection.nodes as Record<string, unknown>[])[0]!.owner = { id: "O_changed" };
      }
    };
  });
});

test("both Project connections reject malformed, empty-progress, repeated and cyclic page cursors before writes", async () => {
  const cases: ((read: ProjectReadFixture) => void)[] = [
    (read) => { delete read.connection.pageInfo; },
    (read) => { read.connection.pageInfo = null; },
    (read) => { (read.connection.pageInfo as Record<string, unknown>).hasNextPage = "true"; },
    (read) => { delete (read.connection.pageInfo as Record<string, unknown>).endCursor; },
    (read) => { (read.connection.pageInfo as Record<string, unknown>).endCursor = ""; },
    (read) => { (read.connection.pageInfo as Record<string, unknown>).endCursor = 7; },
    (read) => { (read.connection.pageInfo as Record<string, unknown>).endCursor = read.after; },
    (read) => { read.connection.nodes = []; },
  ];
  for (const kind of ["discovery", "fields"] as const) {
    for (const corrupt of cases) await assertProjectPrewriteRefusal((fixture) => {
      fixture.controls.discoveryPageSize = kind === "discovery" ? 1 : 100;
      fixture.controls.fieldsPageSize = kind === "fields" ? 1 : 100;
      addProjectCandidates(fixture, 2, "after");
      fixture.controls.onRead = (read) => { if (read.kind === kind && read.after !== null) corrupt(read); };
    });
    await assertProjectPrewriteRefusal((fixture) => {
      fixture.controls.discoveryPageSize = kind === "discovery" ? 1 : 100;
      fixture.controls.fieldsPageSize = kind === "fields" ? 1 : 100;
      addProjectCandidates(fixture, 3, "after");
      fixture.controls.onRead = (read) => {
        if (read.kind === kind && read.after?.endsWith(":2")) (read.connection.pageInfo as Record<string, unknown>).endCursor = kind === "discovery" ? "projects:1" : "fields:PVT_1:1";
      };
    });
  }
});

test("maxPages refuses either unfinished Project connection without accepting partial absence or fields", async () => {
  for (const kind of ["discovery", "fields"] as const) {
    const fake = fakeGithub();
    const fixture = projectGithub(fake, "populated");
    fixture.controls.discoveryPageSize = kind === "discovery" ? 1 : 100;
    fixture.controls.fieldsPageSize = kind === "fields" ? 1 : 100;
    addProjectCandidates(fixture, 2);
    const before = structuredClone(fixture.project);
    await assert.rejects(KIND_ADAPTERS.project.read({ ...contextOf(fake), maxPages: 1 }, projectDeclaration(false)), (error: unknown) => isForgeError(error, "forge_list_oversized"));
    assert.equal(fixture.reads.filter((read) => read.kind === kind).length, 1, "the adapter does not issue a page beyond the caller's bound");
    assert.deepEqual(fixture.writes, []);
    assert.deepEqual(fixture.project, before);
  }
  for (const maxPages of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const fake = fakeGithub();
    const fixture = projectGithub(fake, "populated");
    await assert.rejects(KIND_ADAPTERS.project.read({ ...contextOf(fake), maxPages }, projectDeclaration()), (error: unknown) => isForgeError(error, "forge_request_invalid"));
    assert.deepEqual(fake.requests, [], "an invalid local bound is refused before any provider query");
    assert.deepEqual(fixture.writes, []);
  }
});

async function assertLaterProjectPageBudget(kind: "discovery" | "fields", fresh = false) {
  const fake = fakeGithub();
  const fixture = projectGithub(fake, fresh ? "missing" : "populated");
  if (!fresh) addProjectCandidates(fixture, 2, "after");
  fixture.controls.discoveryPageSize = kind === "discovery" ? 1 : 100;
  fixture.controls.fieldsPageSize = kind === "fields" ? 3 : 100;
  const resetEpoch = Math.floor(Date.now() / 1000) + 600;
  const message = "API rate limit exceeded";
  const headers = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(resetEpoch) };
  const original = classifyGithubAnswer(403, new Headers(headers), JSON.stringify({ message }), "POST", "/graphql");
  let armed = true;
  fixture.controls.onRead = (read) => {
    if (armed && read.kind === kind && read.after === null && (!fresh || fixture.project.created)) {
      armed = false;
      fake.refuseNext({ method: "POST", path: /^\/graphql$/u }, { status: 403, message, headers });
    }
  };
  const declared = projectDeclaration(false);
  const operation = fresh
    ? KIND_ADAPTERS.project.create(contextOf(fake), declared, declared.desired)
    : KIND_ADAPTERS.project.read(contextOf(fake), declared);
  await assert.rejects(operation, (error: unknown) => {
    assert.ok(isForgeError(error, "github_rate_limited"));
    assert.equal(error.forgeClass, original.forgeClass);
    assert.equal(error.retryable, original.retryable);
    assert.equal(error.message, original.message);
    assert.deepEqual(Object.fromEntries(Object.keys(original.facts).map((key) => [key, error.facts[key]])), original.facts);
    if (fresh) {
      assert.equal(error.facts.createdProjectId, "PVT_1");
      assert.equal(error.facts.creationMayHaveOccurred, true);
    }
    return true;
  });
  const requests = fake.requests.filter((request) => request.path === "/graphql" && /^\s*query\b/u.test((request.body as { query: string }).query)
    && (kind === "discovery" ? /\bprojectsV2\s*\(/u : /\bnode\s*\(/u).test((request.body as { query: string }).query));
  assert.equal(requests.length, 2, "the refused later page is neither retried nor treated as a completed prefix");
  const refusedAfter = (requests[1]!.body as { variables: { after: unknown } }).variables.after;
  assert.equal(typeof refusedAfter, "string");
  assert.notEqual(refusedAfter, "");
  assert.ok((refusedAfter as string).startsWith(kind === "discovery" ? "projects:" : "fields:PVT_1:"));
  const prior = fixture.reads.find((read) => read.kind === kind && read.after === null)!;
  assert.equal(refusedAfter, (prior.connection.pageInfo as { endCursor: unknown }).endCursor, "the refused request advances to the exact cursor the previous connection page returned");
  assert.equal(fixture.writes.length, fresh ? 1 : 0);
  if (fresh) assert.ok(fixture.writes[0]!.query.includes("createProjectV2("));
  assert.equal(fixture.project.fields.find((field) => field.name === "Status")!.options![0]!.id, "O_todo");
}

test("later discovery and field-page budget refusals retain canonical typed facts without retries or writes", async () => {
  await assertLaterProjectPageBudget("discovery");
  await assertLaterProjectPageBudget("fields");
});

test("a later field-page budget refusal after native creation retains the actual created ID and original refusal", async () => {
  await assertLaterProjectPageBudget("fields", true);
});

test("native Project reads reject disappeared, wrong-type, wrong-ID, renamed and foreign-owner nodes on every field page", async () => {
  const cases: ((read: ProjectReadFixture) => void)[] = [
    (read) => { read.data.node = null; },
    (read) => { (read.data.node as Record<string, unknown>).__typename = "Issue"; },
    (read) => { (read.data.node as Record<string, unknown>).id = "PVT_other"; },
    (read) => { (read.data.node as Record<string, unknown>).title = "Renamed elsewhere"; },
    (read) => { (read.data.node as Record<string, unknown>).public = "true"; },
    (read) => { (read.data.node as Record<string, unknown>).public = false; },
    (read) => { (read.data.node as Record<string, unknown>).owner = null; },
    (read) => { (read.data.node as Record<string, unknown>).owner = { id: "O_foreign" }; },
    (read) => { read.data.organization = null; },
    (read) => {
      (read.data.organization as Record<string, unknown>).id = "O_changed";
      (read.data.node as Record<string, unknown>).owner = { id: "O_changed" };
    },
  ];
  for (const later of [false, true]) for (const corrupt of cases) await assertProjectPrewriteRefusal((fixture) => {
    fixture.controls.fieldsPageSize = 5;
    fixture.controls.onRead = (read) => { if (read.kind === "fields" && (read.after !== null) === later) corrupt(read); };
  });
});

test("a missing native fields connection cannot be replaced by a similarly named alias", async () => {
  await assertProjectPrewriteRefusal((fixture) => {
    fixture.controls.onRead = (read) => {
      if (read.kind === "fields") {
        const node = read.data.node as Record<string, unknown>;
        node.otherFields = node.fields;
        delete node.fields;
      }
    };
  });
});

test("malformed later native field pages refuse rather than treating missing raw fields as new", async () => {
  const cases: ((read: ProjectReadFixture) => void)[] = [
    (read) => { (read.data.node as Record<string, unknown>).fields = null; },
    (read) => { read.connection.nodes = null; },
    (read) => { read.connection.nodes = [null]; },
    (read) => { (read.connection.nodes as Record<string, unknown>[])[0]!.id = ""; },
    (read) => { (read.connection.nodes as Record<string, unknown>[])[0]!.name = ""; },
    (read) => { (read.connection.nodes as Record<string, unknown>[])[0]!.dataType = null; },
  ];
  for (const corrupt of cases) await assertProjectPrewriteRefusal((fixture) => {
    fixture.controls.fieldsPageSize = 5;
    fixture.controls.onRead = (read) => { if (read.kind === "fields" && read.after !== null) corrupt(read); };
  });
});

test("managed-field names and native IDs remain unambiguous beyond the old field prefix before visibility changes", async () => {
  for (const duplicate of ["name", "id"] as const) await assertProjectPrewriteRefusal((fixture) => {
    padProjectFields(fixture, 60);
    fixture.controls.fieldsPageSize = 17;
    fixture.project.fields.push(duplicate === "name"
      ? { ...structuredClone(fixture.project.fields.find((field) => field.name === "Severity")!), id: "F_later_duplicate" }
      : { id: "F_status", name: "Later unmanaged alias", dataType: "TEXT" });
  });
});

test("a same-title decoy appearing after planning cannot redirect native prewrite or readback", async () => {
  const fake = fakeGithub();
  const fixture = projectGithub(fake, "populated");
  const declared = projectDeclaration(false);
  const found = await KIND_ADAPTERS.project.read(contextOf(fake), declared);
  assert.ok(found !== undefined);
  const cutoff = fixture.reads.length;
  const decoy = addProjectCandidates(fixture, 1)[0]!;
  decoy.title = fixture.project.title;
  const beforeDecoy = structuredClone(decoy), beforeItems = structuredClone(fixture.project.items);
  await KIND_ADAPTERS.project.update(contextOf(fake), declared, declared.desired, found);
  assert.ok(fixture.writes.length > 0, "the operation remains bound to the previously selected native board");
  assert.deepEqual(decoy, beforeDecoy);
  assert.deepEqual(fixture.project.items, beforeItems);
  assert.ok(fixture.reads.slice(cutoff).every((read) => read.kind === "fields" && read.projectId === found.id), "prewrite and readback use the pinned native node rather than rerunning title discovery");
});

test("a vanished planned native Project cannot be replaced by a same-title board", async () => {
  const fake = fakeGithub();
  const fixture = projectGithub(fake, "populated");
  const declared = projectDeclaration(false);
  const found = await KIND_ADAPTERS.project.read(contextOf(fake), declared);
  assert.ok(found !== undefined);
  const cutoff = fixture.reads.length;
  const decoy = addProjectCandidates(fixture, 1)[0]!;
  decoy.title = fixture.project.title;
  fixture.controls.hideCreatedProject = true;
  const before = structuredClone(fixture.project), beforeDecoy = structuredClone(decoy);
  await assert.rejects(KIND_ADAPTERS.project.update(contextOf(fake), declared, declared.desired, found), (error: unknown) => isForgeError(error, "github_response_invalid"));
  assert.deepEqual(fixture.writes, []);
  assert.deepEqual(fixture.project, before);
  assert.deepEqual(decoy, beforeDecoy);
  assert.ok(fixture.reads.slice(cutoff).every((read) => read.kind === "fields" && read.projectId === found.id));
});

test("fresh complete discovery of an existing exact-title Project refuses creation before any native mutation", async () => {
  const fake = fakeGithub();
  const fixture = projectGithub(fake, "populated");
  addProjectCandidates(fixture, 23);
  fixture.controls.discoveryPageSize = 7;
  const before = structuredClone(fixture.project);
  const declared = projectDeclaration(false);
  await assert.rejects(KIND_ADAPTERS.project.create(contextOf(fake), declared, declared.desired), (error: unknown) => isForgeError(error, "github_response_invalid"));
  assert.deepEqual(fixture.writes, [], "a stale earlier absence must not create a duplicate or initialize the existing board");
  assert.deepEqual(fixture.project, before);
  assert.equal(fixture.reads.filter((read) => read.kind === "discovery").length, 4);
});

test("native creation initializes only its returned node even if a same-title decoy appears before readback", async () => {
  const fake = fakeGithub();
  const fixture = projectGithub(fake);
  let creationCutoff = -1;
  let decoy: ProjectStateFixture | undefined;
  let beforeDecoy: ProjectStateFixture | undefined;
  fixture.controls.afterCreate = () => {
    creationCutoff = fixture.reads.length;
    decoy = addProjectCandidates(fixture, 1)[0]!;
    decoy.title = fixture.project.title;
    beforeDecoy = structuredClone(decoy);
  };
  const declared = projectDeclaration(false);
  const desired = { ...(declared.desired as Record<string, unknown>), status: ["Intake", "Ready"] };
  await KIND_ADAPTERS.project.create(contextOf(fake), { ...declared, desired }, desired);
  assert.equal(fixture.writes.filter((write) => write.query.includes("createProjectV2(")).length, 1);
  assert.ok(creationCutoff >= 0);
  assert.ok(fixture.reads.slice(creationCutoff).length > 0);
  assert.ok(fixture.reads.slice(creationCutoff).every((read) => read.kind === "fields" && read.projectId === "PVT_1"), "actual create response identity feeds every initialization/readback page directly");
  assert.deepEqual(decoy, beforeDecoy);
  assert.deepEqual(fixture.project.fields.find((field) => field.name === "Status")!.options!.map((option) => option.name), ["Intake", "Ready"]);
  assert.ok(fixture.itemScopes.length > 0);
  assert.ok(fixture.itemScopes.every((scope) => scope.query === "" && [...new Set(scope.archivedStates)].sort().join(",") === "ARCHIVED,NOT_ARCHIVED"));
});

/** Arrange observations in the existing stateful Project provider, retaining its mutation oracle. */
function projectItemsFixture(itemCount = 3, valuesPerItem = 1) {
  const fake = fakeGithub();
  const fixture = projectGithub(fake, "populated");
  fixture.project.items = Array.from({ length: itemCount }, (_, index) => ({
    id: `PVTI_read_${String(index)}`, type: "ISSUE", isArchived: index % 2 === 1, note: "Retained history", values: {},
    content: { __typename: "Issue", id: `I_read_${String(index)}`, number: index + 1, title: `Issue ${String(index)}`,
      url: `https://github.com/${ORG}/${REPO}/issues/${String(index + 1)}`, repository: { id: "R_read", nameWithOwner: `${ORG}/${REPO}` } },
    fieldValues: Array.from({ length: valuesPerItem }, (_, value) => ({
      __typename: "ProjectV2ItemFieldTextValue", id: `PVTFV_read_${String(index)}_${String(value)}`,
      field: { id: `F_read_${String(value)}`, name: `Field ${String(value)}`, dataType: "TEXT" }, text: `Value ${String(index)}:${String(value)}`,
    })),
  }));
  const read = async (maxPages = 10): Promise<ProjectItemsRead> => {
    const before = structuredClone(fixture.projects);
    try { return await readProjectItems({ ...contextOf(fake), maxPages }, fixture.project.id, fixture.project.title); }
    finally {
      assert.deepEqual(fixture.projects, before, "an observation cannot change board state, options, item history or views");
      assert.deepEqual(fixture.writes, [], "GraphQL mutations are writes");
      assert.ok(fake.requests.every((request) => request.path === "/graphql" && /^\s*query\b/u.test((request.body as { query: string }).query)));
    }
  };
  return { fake, fixture, read };
}

test("Project item and per-item value populations beyond one hundred advance independent native cursors", async () => {
  const { fixture, read } = projectItemsFixture(103, 0);
  fixture.controls.itemsPageSize = 43;
  fixture.controls.valuesPageSize = 31;
  for (const item of fixture.project.items.slice(0, 2)) item.fieldValues = Array.from({ length: 103 }, (_, index) => ({
    __typename: "ProjectV2ItemFieldTextValue", id: `PVTFV_${item.id}_${String(index)}`,
    field: { id: `F_large_${String(index)}`, name: `Native field ${String(index)}`, dataType: "TEXT" }, text: `Native value ${String(index)}`,
  }));
  const report = await read(4);
  assert.equal(report.semanticComplete, true);
  assert.equal(report.items.nodes.length, 103);
  assert.equal(report.items.pageCount, 3);
  assert.equal(report.items.exhausted, true);
  assert.equal(report.items.failureCode, null);
  assert.equal(report.items.nodes.filter((item) => item.isArchived).length, 51);
  for (const item of report.items.nodes.slice(0, 2)) {
    assert.equal(item.fieldValues.nodes.length, 103);
    assert.equal(item.fieldValues.pageCount, 4, "maxPages belongs to each connection, not the sum of independent scopes");
    assert.equal(item.fieldValues.exhausted, true);
    assert.equal(item.fieldValues.nodes[102]!.value, "Native value 102");
  }
  assert.ok(fixture.reads.filter((page) => page.kind === "items").every((page) => page.after === null || page.after.startsWith("items:PVT_1:")));
  assert.ok(fixture.reads.filter((page) => page.kind === "values").every((page) => page.after === null || page.after.startsWith(`values:PVT_1:${page.itemId!}:`)));
  assert.ok(fixture.itemScopes.length > 0 && fixture.itemScopes.every((scope) => scope.query === "" && [...new Set(scope.archivedStates)].sort().join(",") === "ARCHIVED,NOT_ARCHIVED"));
});

test("Project observation bounds retain only validated prefixes and do not start later value scopes", async () => {
  for (const kind of ["items", "values"] as const) {
    const { fixture, read } = projectItemsFixture(3, 3);
    fixture.controls.itemsPageSize = kind === "items" ? 1 : 100;
    fixture.controls.valuesPageSize = kind === "values" ? 1 : 100;
    const report = await read(1);
    assert.equal(report.semanticComplete, false);
    const partial = kind === "items" ? report.items : report.items.nodes[0]!.fieldValues;
    assert.equal(partial.nodes.length, 1);
    assert.equal(partial.pageCount, 1);
    assert.equal(partial.endCursor, kind === "items" ? "items:PVT_1:1" : "values:PVT_1:PVTI_read_0:1");
    assert.equal(partial.exhausted, false);
    assert.equal(partial.failureCode, "forge_list_oversized");
    assert.equal(fixture.reads.filter((page) => page.kind === kind).length, 1);
    const unread = kind === "items" ? report.items.nodes : report.items.nodes.slice(1);
    assert.ok(unread.length > 0 && unread.every((item) => item.fieldValues.notRead && item.fieldValues.pageCount === 0 && item.fieldValues.endCursor === null && item.fieldValues.failureCode === "forge_list_oversized"));
    assert.equal(fixture.reads.filter((page) => page.kind === "values").length, kind === "items" ? 0 : 1);
  }
});

test("later Project observation budget and permission refusals preserve earlier scopes without retries", async () => {
  const failures: readonly Readonly<{ message: string; headers: Record<string, string> }>[] = [
    { message: "API rate limit exceeded", headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 600) } },
    { message: "Resource not accessible by integration", headers: {} },
  ];
  for (const kind of ["items", "values"] as const) for (const failure of failures) {
    const { fake, fixture, read } = projectItemsFixture(3, 2);
    fixture.controls.itemsPageSize = kind === "items" ? 1 : 100;
    fixture.controls.valuesPageSize = 1;
    const expected = classifyGithubAnswer(403, new Headers(failure.headers), JSON.stringify({ message: failure.message }), "POST", "/graphql").forgeCode;
    let armed = true;
    fixture.controls.onRead = (page) => {
      if (armed && page.kind === kind && page.after === null && (kind === "items" || page.itemId === "PVTI_read_1")) {
        armed = false;
        fake.refuseNext({ method: "POST", path: /^\/graphql$/u }, { status: 403, message: failure.message, headers: failure.headers });
      }
    };
    const report = await read();
    assert.equal(armed, false);
    assert.equal(report.semanticComplete, false);
    const partial = kind === "items" ? report.items : report.items.nodes[1]!.fieldValues;
    assert.equal(partial.nodes.length, 1);
    assert.equal(partial.pageCount, 1);
    assert.equal(partial.exhausted, false);
    assert.equal(partial.failureCode, expected);
    if (kind === "values") {
      assert.equal(report.items.nodes[0]!.fieldValues.exhausted, true, "an earlier completed item retains its independent truth");
      assert.equal(report.items.nodes[0]!.fieldValues.nodes.length, 2);
      assert.equal(report.items.nodes[2]!.fieldValues.notRead, true);
      assert.equal(report.items.nodes[2]!.fieldValues.failureCode, expected);
      assert.ok(!fixture.reads.some((page) => page.kind === "values" && page.itemId === "PVTI_read_2"));
    } else assert.ok(report.items.nodes.every((item) => item.fieldValues.notRead));
    const requests = fake.requests.filter((request) => (request.body as { query: string }).query.includes(kind === "items" ? "query ProjectItems(" : "query ProjectItemValues(")
      && (kind === "items" || (request.body as { variables: { itemId: string } }).variables.itemId === "PVTI_read_1"));
    assert.equal(requests.length, 2, "a refused later page is neither retried nor treated as completed");
  }
});

test("malformed, repeated and cyclic observer cursors exclude the entire invalid page", async () => {
  const corruptions: ((page: ProjectReadFixture) => void)[] = [
    (page) => { delete page.connection.pageInfo; },
    (page) => { page.connection.pageInfo = null; },
    (page) => { (page.connection.pageInfo as Record<string, unknown>).hasNextPage = "true"; },
    (page) => { delete (page.connection.pageInfo as Record<string, unknown>).endCursor; },
    (page) => { (page.connection.pageInfo as Record<string, unknown>).endCursor = ""; },
    (page) => { (page.connection.pageInfo as Record<string, unknown>).endCursor = 7; },
    (page) => { (page.connection.pageInfo as Record<string, unknown>).endCursor = page.after; },
    (page) => { page.connection.nodes = []; },
    (page) => { page.connection.nodes = null; },
  ];
  for (const kind of ["items", "values"] as const) for (const corrupt of corruptions) {
    const { fixture, read } = projectItemsFixture(3, 3);
    fixture.controls.itemsPageSize = kind === "items" ? 1 : 100;
    fixture.controls.valuesPageSize = kind === "values" ? 1 : 100;
    fixture.controls.onRead = (page) => { if (page.kind === kind && page.after !== null) corrupt(page); };
    const report = await read();
    const partial = kind === "items" ? report.items : report.items.nodes[0]!.fieldValues;
    assert.equal(partial.failureCode, "github_response_invalid");
    assert.equal(partial.pageCount, 1);
    assert.equal(partial.nodes.length, 1);
    assert.equal(partial.exhausted, false);
    assert.equal(partial.endCursor, kind === "items" ? "items:PVT_1:1" : "values:PVT_1:PVTI_read_0:1");
  }
  for (const kind of ["items", "values"] as const) {
    const { fixture, read } = projectItemsFixture(4, 4);
    fixture.controls.itemsPageSize = kind === "items" ? 1 : 100;
    fixture.controls.valuesPageSize = kind === "values" ? 1 : 100;
    fixture.controls.onRead = (page) => { if (page.kind === kind && page.after?.endsWith(":2")) (page.connection.pageInfo as Record<string, unknown>).endCursor = kind === "items" ? "items:PVT_1:1" : "values:PVT_1:PVTI_read_0:1"; };
    const report = await read();
    const partial = kind === "items" ? report.items : report.items.nodes[0]!.fieldValues;
    assert.equal(partial.failureCode, "github_response_invalid");
    assert.equal(partial.pageCount, 2);
    assert.equal(partial.nodes.length, 2);
  }
});

test("Project item IDs, field IDs and actual value Node IDs have distinct duplicate refusals", async () => {
  for (const duplicate of ["item", "field", "value"] as const) {
    const { fixture, read } = projectItemsFixture(3, 3);
    fixture.controls.itemsPageSize = duplicate === "item" ? 1 : 100;
    fixture.controls.valuesPageSize = duplicate === "item" ? 100 : 1;
    if (duplicate === "item") fixture.project.items[1]!.id = fixture.project.items[0]!.id;
    else {
      const values = fixture.project.items[0]!.fieldValues!;
      if (duplicate === "field") values[1]!.field = structuredClone(values[0]!.field);
      else values[1]!.id = values[0]!.id;
    }
    const report = await read();
    const partial = duplicate === "item" ? report.items : report.items.nodes[0]!.fieldValues;
    assert.equal(partial.failureCode, "github_response_invalid");
    assert.equal(partial.pageCount, 1);
    assert.equal(partial.nodes.length, 1);
  }
  const { fixture, read } = projectItemsFixture(2, 0);
  fixture.project.items[1]!.id = fixture.project.items[0]!.id;
  const report = await read();
  assert.equal(report.items.failureCode, "github_response_invalid");
  assert.deepEqual(report.items.nodes, []);
  assert.equal(report.items.pageCount, 0);
  assert.equal(report.items.endCursor, null);
});

test("native Project and item identity must remain exact on every observer page", async () => {
  const corruptions: ((page: ProjectReadFixture, project: Record<string, unknown>) => void)[] = [
    (page) => { page.data.node = null; },
    (page) => { (page.data.node as Record<string, unknown>).__typename = "ForeignNode"; },
    (page) => { page.data.organization = null; },
    (page) => { (page.data.organization as Record<string, unknown>).id = "O_foreign"; },
    (_page, project) => { project.id = "PVT_other"; },
    (_page, project) => { project.title = "A different board"; },
    (_page, project) => { project.public = "true"; },
    (_page, project) => { project.owner = null; },
    (_page, project) => { project.owner = { id: "O_foreign" }; },
  ];
  for (const kind of ["items", "values"] as const) for (const later of [false, true]) for (const corrupt of corruptions) {
    const { fixture, read } = projectItemsFixture(3, 3);
    fixture.controls.itemsPageSize = kind === "items" ? 1 : 100;
    fixture.controls.valuesPageSize = kind === "values" ? 1 : 100;
    fixture.controls.onRead = (page) => {
      if (page.kind !== kind || (page.after !== null) !== later) return;
      const node = page.data.node as Record<string, unknown>;
      corrupt(page, kind === "items" ? node : node.project as Record<string, unknown>);
    };
    const report = await read();
    const partial = kind === "items" ? report.items : report.items.nodes[0]!.fieldValues;
    assert.equal(partial.failureCode, "github_response_invalid");
    assert.equal(partial.pageCount, later ? 1 : 0);
    assert.equal(partial.nodes.length, later ? 1 : 0);
    assert.equal(report.semanticComplete, false);
  }
  const itemCorruptions: ((node: Record<string, unknown>) => void)[] = [
    (node) => { node.__typename = "Issue"; },
    (node) => { node.id = "PVTI_foreign"; },
    (node) => { node.isArchived = true; },
    (node) => { (node.content as Record<string, unknown>).id = "I_replaced"; },
  ];
  for (const corrupt of itemCorruptions) {
    const { fixture, read } = projectItemsFixture(2, 2);
    fixture.controls.onRead = (page) => { if (page.kind === "values") corrupt(page.data.node as Record<string, unknown>); };
    const report = await read();
    assert.equal(report.items.nodes[0]!.fieldValues.failureCode, "github_response_invalid");
    assert.equal(report.items.nodes[0]!.fieldValues.pageCount, 0);
    assert.equal(report.items.nodes[1]!.fieldValues.notRead, true);
  }
  for (const kind of ["items", "values"] as const) {
    const { fixture, read } = projectItemsFixture(3, 3);
    fixture.controls.itemsPageSize = kind === "items" ? 1 : 100;
    fixture.controls.onRead = (page) => {
      if (page.kind !== kind || (kind === "items" && page.after === null)) return;
      const node = page.data.node as Record<string, unknown>;
      (kind === "items" ? node : node.project as Record<string, unknown>).public = false;
    };
    const report = await read();
    assert.equal((kind === "items" ? report.items : report.items.nodes[0]!.fieldValues).failureCode, "github_response_invalid");
  }
});

test("Project scalar values and content variants preserve their actual identities and typed values", async () => {
  const { fixture, read } = projectItemsFixture(3, 0);
  fixture.project.items[1]!.type = "PULL_REQUEST";
  fixture.project.items[1]!.content!.__typename = "PullRequest";
  fixture.project.items[2]!.type = "DRAFT_ISSUE";
  fixture.project.items[2]!.content = { __typename: "DraftIssue", id: "DI_native", title: "Native draft" };
  const scalars: readonly (readonly [string, string, Record<string, unknown>, unknown])[] = [
    ["Text", "TEXT", { text: "Retained text" }, "Retained text"],
    ["Number", "NUMBER", { number: 3.5 }, 3.5],
    ["Date", "DATE", { date: "2026-11-29" }, "2026-11-29"],
    ["SingleSelect", "SINGLE_SELECT", { optionId: "O_native", name: "Doing", color: "BLUE", description: "Keep presentation" }, { optionId: "O_native", name: "Doing", color: "BLUE", description: "Keep presentation" }],
    ["Iteration", "ITERATION", { iterationId: "IT_native", title: "Current cycle", startDate: "2026-11-29", duration: 14 }, { iterationId: "IT_native", title: "Current cycle", startDate: "2026-11-29", duration: 14 }],
  ];
  fixture.project.items[0]!.fieldValues = scalars.map(([type, dataType, payload], index) => ({
    __typename: `ProjectV2ItemField${type}Value`, id: `PVTFV_scalar_${String(index)}`,
    field: { id: `F_scalar_${String(index)}`, name: `Scalar ${String(index)}`, dataType }, ...payload,
  }));
  const report = await read();
  assert.equal(report.semanticComplete, true);
  assert.deepEqual(report.items.nodes.map((item) => item.content.kind), ["issue", "pull-request", "draft"]);
  assert.deepEqual(report.items.nodes[2]!.content, { kind: "draft", id: "DI_native", title: "Native draft" });
  assert.deepEqual(report.items.nodes[0]!.fieldValues.nodes.map((value) => value.value), scalars.map(([, , , expected]) => expected));
  assert.deepEqual(report.items.nodes[0]!.fieldValues.nodes.map((value) => value.valueId), scalars.map((_, index) => `PVTFV_scalar_${String(index)}`));
});

test("non-Node collections, future field values and unavailable content stay explicitly unknown", async () => {
  const { fixture, read } = projectItemsFixture(3, 0);
  const nested = ["Label", "Milestone", "PullRequest", "Repository", "Reviewer", "User"];
  fixture.project.items[0]!.fieldValues = [
    ...nested.map((type, index) => ({ __typename: `ProjectV2ItemField${type}Value`, id: "not-a-Node-identity",
      field: { id: `F_collection_${String(index)}`, name: type, dataType: type.toUpperCase() }, labels: { nodes: [{ id: "L_partial" }], pageInfo: { hasNextPage: true, endCursor: "not-read" } } })),
    { __typename: "FutureProjectValue", id: "not-selected", field: { id: "not-selected", name: "Future", dataType: "FUTURE" } },
    { __typename: "FutureProjectValue" }, null,
    { __typename: "ProjectV2ItemFieldMultiSelectValue", id: "PVTFV_multi_native",
      field: { id: "F_multi_native", name: "Native multi-select", dataType: "MULTI_SELECT" } },
  ];
  fixture.project.items[1]!.type = "REDACTED";
  fixture.project.items[1]!.content = null;
  fixture.project.items[2]!.type = "FUTURE";
  fixture.project.items[2]!.content = { __typename: "FutureContent", id: "not-selected" };
  const report = await read();
  assert.equal(report.items.exhausted, true);
  assert.equal(report.semanticComplete, false);
  const values = report.items.nodes[0]!.fieldValues;
  assert.equal(values.exhausted, true, "connection exhaustion is separate from understanding nested values");
  assert.equal(values.nodes.length, 10, "native and unknown values retain their separate identity domains");
  assert.ok(values.nodes.slice(0, 9).every((value) => value.kind === "unknown" && value.valueId === null && value.value === null && value.reason !== null));
  assert.ok(values.nodes.slice(0, 6).every((value, index) => value.field?.id === `F_collection_${String(index)}`));
  assert.ok(values.nodes.slice(6, 9).every((value) => value.field === null));
  assert.deepEqual(values.nodes[9], { kind: "unknown", nativeType: "ProjectV2ItemFieldMultiSelectValue", valueId: "PVTFV_multi_native",
    field: { id: "F_multi_native", name: "Native multi-select", dataType: "MULTI_SELECT" }, value: null, reason: "unsupported-value-type" });
  assert.equal(report.items.nodes[1]!.content.kind, "redacted");
  assert.equal(report.items.nodes[2]!.content.kind, "unknown");
  assert.ok(fixture.reads.filter((page) => page.kind === "values").every((page) => !/\b(?:labels|users|reviewers|pullRequests)\s*\(/u.test(page.query)), "this milestone never requests a nested collection prefix");
});

test("invalid Project observation arguments refuse before any provider request", async () => {
  for (const maxPages of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const { fake, read } = projectItemsFixture();
    await assert.rejects(read(maxPages), (error: unknown) => isForgeError(error, "forge_request_invalid"));
    assert.deepEqual(fake.requests, []);
  }
  for (const [id, title] of [["", "Bridlewise"], [" PVT_1", "Bridlewise"], ["PVT_1 ", "Bridlewise"], ["PVT_1", ""]]) {
    const { fake } = projectItemsFixture();
    await assert.rejects(readProjectItems(contextOf(fake), id!, title!), (error: unknown) => isForgeError(error, "forge_request_invalid"));
    assert.deepEqual(fake.requests, []);
  }
});

test("an unavailable native Project cannot be substituted by a visible same-title board", async () => {
  const { fake, fixture, read } = projectItemsFixture(1, 1);
  const decoy = addProjectCandidates(fixture, 1)[0]!;
  decoy.title = fixture.project.title;
  fixture.controls.hideCreatedProject = true;
  const report = await read();
  assert.equal(report.project, null);
  assert.equal(report.items.failureCode, "github_response_invalid");
  assert.deepEqual(report.items.nodes, []);
  assert.equal(report.items.pageCount, 0);
  assert.equal(report.semanticComplete, false);
  assert.equal(fixture.reads.length, 1);
  assert.ok(fake.requests.every((request) => (request.body as { variables: { projectId: string } }).variables.projectId === fixture.project.id));
});

test("malformed known values refuse atomically while unavailable scalar values remain explicit", async () => {
  const malformed: ((value: Record<string, unknown>) => void)[] = [
    (value) => { value.id = ""; },
    (value) => { value.field = null; },
    (value) => { (value.field as Record<string, unknown>).id = ""; },
    (value) => { (value.field as Record<string, unknown>).name = ""; },
    (value) => { (value.field as Record<string, unknown>).dataType = "NUMBER"; },
    (value) => { value.text = 17; },
  ];
  for (const corrupt of malformed) {
    const { fixture, read } = projectItemsFixture(2, 1);
    fixture.controls.onRead = (page) => { if (page.kind === "values") corrupt((page.connection.nodes as Record<string, unknown>[])[0]!); };
    const report = await read();
    assert.equal(report.items.nodes[0]!.fieldValues.failureCode, "github_response_invalid");
    assert.equal(report.items.nodes[0]!.fieldValues.pageCount, 0);
    assert.deepEqual(report.items.nodes[0]!.fieldValues.nodes, []);
    assert.equal(report.items.nodes[1]!.fieldValues.notRead, true);
  }
  for (const missing of ["optionId", "name"] as const) {
    const { fixture, read } = projectItemsFixture(1, 0);
    fixture.project.items[0]!.fieldValues = [{ __typename: "ProjectV2ItemFieldSingleSelectValue", id: "PVTFV_unavailable",
      field: { id: "F_unavailable", name: "Status", dataType: "SINGLE_SELECT" }, optionId: "O_native", name: "Doing", color: "BLUE", description: "Keep", [missing]: null }];
    const report = await read();
    assert.equal(report.items.nodes[0]!.fieldValues.exhausted, true);
    assert.equal(report.items.nodes[0]!.fieldValues.failureCode, null);
    assert.equal(report.items.nodes[0]!.fieldValues.nodes[0]!.kind, "unknown");
    assert.equal(report.items.nodes[0]!.fieldValues.nodes[0]!.reason, "value-unavailable");
    assert.equal(report.semanticComplete, false);
  }
});

test("Project single-select reads refuse an empty nonnull native option ID", async () => {
  const empty = projectItemsFixture(1, 0);
  empty.fixture.project.items[0]!.fieldValues = [{ __typename: "ProjectV2ItemFieldSingleSelectValue", id: "PVTFV_empty_option",
    field: { id: "F_empty_option", name: "Status", dataType: "SINGLE_SELECT" }, optionId: "", name: "Doing", color: "BLUE", description: "Keep" }];
  const emptyReport = await empty.read();
  assert.equal(emptyReport.items.nodes[0]!.fieldValues.failureCode, "github_response_invalid");
  assert.equal(emptyReport.items.nodes[0]!.fieldValues.pageCount, 0);
  assert.deepEqual(emptyReport.items.nodes[0]!.fieldValues.nodes, []);
  assert.equal(emptyReport.semanticComplete, false);
});

test("malformed native item content cannot contribute a validated membership page", async () => {
  const corruptions: ((item: Record<string, unknown>) => void)[] = [
    (item) => { item.id = ""; },
    (item) => { item.type = ""; },
    (item) => { item.isArchived = "false"; },
    (item) => { delete item.content; },
    (item) => { (item.content as Record<string, unknown>).id = ""; },
    (item) => { (item.content as Record<string, unknown>).number = "1"; },
    (item) => { ((item.content as Record<string, unknown>).repository as Record<string, unknown>).id = ""; },
    (item) => { item.type = "REDACTED"; },
  ];
  for (const corrupt of corruptions) {
    const { fixture, read } = projectItemsFixture(2, 0);
    fixture.controls.onRead = (page) => { if (page.kind === "items") corrupt((page.connection.nodes as Record<string, unknown>[])[0]!); };
    const report = await read();
    assert.equal(report.items.failureCode, "github_response_invalid");
    assert.equal(report.items.pageCount, 0);
    assert.deepEqual(report.items.nodes, []);
    assert.equal(report.semanticComplete, false);
  }
});

test("the Project observer fixture never manufactures unselected native safety fields", async () => {
  const { fake, fixture, read } = projectItemsFixture(1, 1);
  fixture.project.items[0]!.fieldValues!.push({ __typename: "ProjectV2ItemFieldMultiSelectValue", id: "PVTFV_multi_selected",
    field: { id: "F_multi_selected", name: "Selected multi-select", dataType: "MULTI_SELECT" } });
  const report = await read();
  assert.equal(report.semanticComplete, false, "a genuine Node identity does not imply supported multi-select semantics");
  assert.equal(report.items.nodes[0]!.fieldValues.nodes[1]!.valueId, "PVTFV_multi_selected");
  assert.equal(report.items.nodes[0]!.fieldValues.nodes[1]!.field?.id, "F_multi_selected");
  assert.equal(report.items.nodes[0]!.fieldValues.nodes[1]!.reason, "unsupported-value-type");
  const items = fixture.reads.find((page) => page.kind === "items")!;
  const values = fixture.reads.find((page) => page.kind === "values")!;
  const without = async (page: ProjectReadFixture, expression: RegExp) => {
    const query = page.query.replace(expression, "$1");
    assert.notEqual(query, page.query, "the control must remove the actual selected field");
    return contextOf(fake).client.graphql<{ node: Record<string, unknown> }>(query, page.variables);
  };
  const itemIdentity = await without(items, /(\bnodes\s*\{)\s*id\b/u);
  assert.equal(Object.hasOwn(((itemIdentity.node.items as { nodes: Record<string, unknown>[] }).nodes)[0]!, "id"), false);
  const contentIdentity = await without(items, /(\.\.\.\s+on\s+Issue\s*\{)\s*id\b/u);
  assert.equal(Object.hasOwn(((contentIdentity.node.items as { nodes: { content: Record<string, unknown> }[] }).nodes)[0]!.content, "id"), false);
  const valueIdentity = await without(values, /(\.\.\.\s+on\s+ProjectV2ItemFieldValueCommon\s*\{)\s*id\b/u);
  assert.equal(Object.hasOwn((valueIdentity.node.fieldValues as { nodes: Record<string, unknown>[] }).nodes[0]!, "id"), false);
  assert.equal(Object.hasOwn((valueIdentity.node.fieldValues as { nodes: Record<string, unknown>[] }).nodes[1]!, "id"), false);
  const fieldIdentity = await without(values, /(\.\.\.\s+on\s+ProjectV2FieldCommon\s*\{)\s*id\b/u);
  assert.equal(Object.hasOwn((fieldIdentity.node.fieldValues as { nodes: { field: Record<string, unknown> }[] }).nodes[0]!.field, "id"), false);
  assert.equal(Object.hasOwn((fieldIdentity.node.fieldValues as { nodes: { field: Record<string, unknown> }[] }).nodes[1]!.field, "id"), false);
  const projectIdentity = await without(values, /(\bproject\s*\{)\s*id\b/u);
  assert.equal(Object.hasOwn(projectIdentity.node.project as Record<string, unknown>, "id"), false);
  const boardIdentity = await without(items, /(\.\.\.\s+on\s+ProjectV2\s*\{)\s*id\b/u);
  assert.equal(Object.hasOwn(boardIdentity.node, "id"), false);
  const repositoryIdentity = await without(items, /(\brepository\s*\{)\s*id\b/u);
  assert.equal(Object.hasOwn((repositoryIdentity.node.items as { nodes: { content: { repository: Record<string, unknown> } }[] }).nodes[0]!.content.repository, "id"), false);
  assert.deepEqual(fixture.writes, []);
});

function projectItemsCli(fake: FakeGithub, maxPages = SETTINGS.request.maxPages) {
  const progress: string[] = [];
  const top = createTempDir("forge-project-items-cli-");
  const wiring = {
    settings: () => ({ ...SETTINGS, request: { ...SETTINGS.request, maxPages } }), endpoint: () => fake.endpoint(),
    keyHome: () => assert.fail("Project item reads do not need App keys"),
    maintainerCli: () => assert.fail("Project item reads do not run gh"),
    appsPage: () => assert.fail("Project item reads serve no page"),
  };
  return { progress, run: (...argv: string[]) => runForgeCli(top, argv, (line) => progress.push(line), wiring) };
}

test("Project items CLI rejects malformed requests before queries and marks partial or unknown reads failed", async () => {
  const { fake, fixture } = projectItemsFixture(3, 1);
  const { run, progress } = projectItemsCli(fake, 1);
  const variable = "FORGE_PROJECT_ITEMS_ARGS_TOKEN";
  const previous = process.env[variable];
  process.env[variable] = fake.userToken("maintainer");
  try {
    const invalid = [
      ["project", "items"], ["project", "items", "--id"], ["project", "items", "--id", "", "--token-env", variable],
      ["project", "items", "--id", " PVT_1", "--token-env", variable], ["project", "items", "--id", "PVT_1"],
      ["project", "items", "--id", "PVT_1", "--id", "PVT_1", "--token-env", variable],
      ["project", "items", "--id", "PVT_1", "--token-env", "lower-case"],
      ["project", "items", "--id", "PVT_1", "--token-env", variable, "--token-stdin"],
      ["project", "items", "--id", "PVT_1", "--token-env", variable, "--accept-loosening", "project:x:y"],
      ["project", "write", "--id", "PVT_1", "--token-env", variable],
    ];
    for (const argv of invalid) await assert.rejects(run(...argv), (error: unknown) => isForgeError(error, "forge_usage"), argv.join(" "));
    assert.deepEqual(fake.requests, []);
    assert.equal(progress.length, 0);
    const before = structuredClone(fixture.projects);
    fixture.controls.itemsPageSize = 1;
    const partial = await run("project", "items", "--id", "PVT_1", "--token-env", variable);
    assert.equal(partial.result.status, "fail");
    assert.equal((partial.result.result as ProjectItemsRead).items.failureCode, "forge_list_oversized");
    assert.deepEqual(fixture.projects, before);
    fixture.controls.itemsPageSize = 100;
    fixture.project.items[0]!.fieldValues = [{ __typename: "FutureProjectValue" }];
    const unknownBefore = structuredClone(fixture.projects);
    const unknown = await run("project", "items", "--id", "PVT_1", "--token-env", variable);
    assert.equal(unknown.result.status, "fail");
    assert.equal((unknown.result.result as ProjectItemsRead).items.exhausted, true);
    assert.equal((unknown.result.result as ProjectItemsRead).semanticComplete, false);
    assert.deepEqual(fixture.writes, []);
    assert.deepEqual(fixture.projects, unknownBefore);
    assert.ok(progress.every((line) => !line.includes(process.env[variable]!)));
  } finally {
    if (previous === undefined) delete process.env[variable]; else process.env[variable] = previous;
  }
});

test("Project items CLI reads native content and field values without mutating the board", async () => {
  const fake = fakeGithub();
  const fixture = projectGithub(fake, "populated");
  fixture.project.items = [false, true].map((isArchived, index) => ({
    id: `PVTI_observed_${String(index)}`, type: "ISSUE", isArchived, note: "Retained item history",
    values: { F_manual: "Actual native field value" },
    content: { __typename: "Issue", id: `I_observed_${String(index)}`, number: 830 + index,
      title: `Observed native issue ${String(index)}`, url: `https://github.com/${ORG}/${REPO}/issues/${String(830 + index)}`,
      repository: { id: "R_observed", nameWithOwner: `${ORG}/${REPO}` } },
    fieldValues: [{ __typename: "ProjectV2ItemFieldTextValue", id: `PVTFV_observed_${String(index)}`,
      field: { id: "F_manual", name: "Historical notes", dataType: "TEXT" }, text: "Actual native field value" }],
  }));
  const before = structuredClone(fixture.projects);
  const { run, progress } = projectItemsCli(fake);
  const variable = "FORGE_PROJECT_ITEMS_TEST_TOKEN";
  const previous = process.env[variable];
  process.env[variable] = fake.userToken("maintainer");
  try {
    const answer = await run("project", "items", "--id", fixture.project.id, "--token-env", variable);
    assert.equal(answer.result.status, "pass");
    const report = answer.result.result as {
      verb: string; project: { id: string; title: string }; semanticComplete: boolean;
      items: { nodes: { id: string; isArchived: boolean; content: { kind: string; id: string; repository: { id: string; nameWithOwner: string } };
        fieldValues: { nodes: { kind: string; valueId: string; field: { id: string }; value: unknown }[]; exhausted: boolean; failureCode: string | null; notRead: boolean } }[];
        pageCount: number; exhausted: boolean; failureCode: string | null };
    };
    assert.equal(report.verb, "project items");
    assert.equal(report.project.id, fixture.project.id);
    assert.equal(report.project.title, fixture.project.title);
    assert.equal(report.semanticComplete, true);
    assert.equal(report.items.pageCount, 1);
    assert.equal(report.items.exhausted, true);
    assert.equal(report.items.failureCode, null);
    assert.deepEqual(report.items.nodes.map((item) => [item.id, item.isArchived]), [["PVTI_observed_0", false], ["PVTI_observed_1", true]]);
    for (const [index, item] of report.items.nodes.entries()) {
      assert.equal(item.content.kind, "issue");
      assert.equal(item.content.id, `I_observed_${String(index)}`);
      assert.deepEqual(item.content.repository, { id: "R_observed", nameWithOwner: `${ORG}/${REPO}` });
      assert.equal(item.fieldValues.exhausted, true);
      assert.equal(item.fieldValues.failureCode, null);
      assert.equal(item.fieldValues.notRead, false);
      assert.equal(item.fieldValues.nodes[0]!.kind, "text");
      assert.equal(item.fieldValues.nodes[0]!.valueId, `PVTFV_observed_${String(index)}`);
      assert.equal(item.fieldValues.nodes[0]!.field.id, "F_manual");
      assert.equal(item.fieldValues.nodes[0]!.value, "Actual native field value", "the value survives the real CLI boundary");
    }
    assert.deepEqual(fixture.writes, [], "GraphQL mutations count as writes too");
    assert.deepEqual(fixture.projects, before);
    assert.ok(fixture.reads.some((read) => read.kind === "items"));
    assert.equal(fixture.reads.filter((read) => read.kind === "values").length, 2);
    assert.ok(fixture.itemScopes.every((scope) => scope.query === "" && [...new Set(scope.archivedStates)].sort().join(",") === "ARCHIVED,NOT_ARCHIVED"));
    assert.ok(fake.requests.every((request) => request.path === "/graphql" && /^\s*query\b/u.test((request.body as { query: string }).query)));
    assert.ok(progress.every((line) => !line.includes(process.env[variable]!)), "credentials stay out of progress output");
  } finally {
    if (previous === undefined) delete process.env[variable]; else process.env[variable] = previous;
  }
});

/** A fake GitHub that answers every kind the declarations use, statefully. */
function wholeGithub(): FakeGithub {
  const fake = fakeGithub();
  fake.objects.set(`/orgs/${ORG}`, { login: ORG });
  fake.objects.set(`/users/amberflag48`, { login: "amberflag48", id: 99 });
  fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 4, installations: ["agent", "verifier", "door", "publisher"].map((role, index) => ({ id: 70 + index, app_id: 1000 + index, app_slug: `bridlewise-${role}` })) });
  fake.collection(`/orgs/${ORG}/teams`, [], "name");
  fake.collection(`/orgs/${ORG}/rulesets`, [], "id", { source_type: "Organization" });
  fake.collection(`/orgs/${ORG}/issue-types`, [{ name: "Task", color: "yellow", is_enabled: true, description: "" }]);
  fake.collection(`/orgs/${ORG}/issue-fields`, []);
  fake.collection(`/orgs/${ORG}/code-security/configurations`, []);
  const propertyValues = new Map<string, Record<string, unknown>[]>();
  fake.route("GET", /^\/repos\/[^/]+\/([^/]+)\/properties\/values$/u, (_request, match) => ({ status: 200, body: propertyValues.get(match[1]!) ?? [] }));
  fake.route("PATCH", /^\/repos\/[^/]+\/([^/]+)\/properties\/values$/u, (request, match) => {
    propertyValues.set(match[1]!, (request.body as { properties: Record<string, unknown>[] }).properties);
    return { status: 204 };
  });
  const teamGrants = new Map<string, string>();
  const ROLE: Record<string, string> = { pull: "read", triage: "triage", push: "write", maintain: "maintain", admin: "admin" };
  fake.route("GET", /^\/orgs\/[^/]+\/teams\/([^/]+)\/repos\/[^/]+\/([^/]+)$/u, (_request, match) => {
    const grant = teamGrants.get(`${match[1]!}/${match[2]!}`);
    return grant === undefined ? { status: 404, body: { message: "Not Found" } } : { status: 200, body: { role_name: ROLE[grant] } };
  });
  fake.route("PUT", /^\/orgs\/[^/]+\/teams\/([^/]+)\/repos\/[^/]+\/([^/]+)$/u, (request, match) => {
    teamGrants.set(`${match[1]!}/${match[2]!}`, (request.body as { permission: string }).permission);
    return { status: 204 };
  });
  const immutable = new Set<string>();
  fake.route("GET", /^\/repos\/[^/]+\/([^/]+)\/immutable-releases$/u, (_request, match) => ({ status: 200, body: { enabled: immutable.has(match[1]!) } }));
  fake.route("PUT", /^\/repos\/[^/]+\/([^/]+)\/immutable-releases$/u, (_request, match) => { immutable.add(match[1]!); return { status: 204 }; });
  const branchPolicies = new Map<string, string[]>();
  fake.route("GET", /^\/repos\/[^/]+\/[^/]+\/environments\/([^/]+)\/deployment-branch-policies$/u, (_request, match) => ({ status: 200, body: { total_count: 0, branch_policies: (branchPolicies.get(match[1]!) ?? []).map((name) => ({ name })) } }));
  fake.route("POST", /^\/repos\/[^/]+\/[^/]+\/environments\/([^/]+)\/deployment-branch-policies$/u, (request, match) => {
    branchPolicies.set(match[1]!, [...(branchPolicies.get(match[1]!) ?? []), (request.body as { name: string }).name]);
    return { status: 200, body: request.body };
  });
  fake.route("PUT", /^\/repos\/[^/]+\/[^/]+\/environments\/([^/]+)$/u, (request, match) => {
    const body = request.body as { reviewers?: { type: string; id: number }[] } & Record<string, unknown>;
    const stored = { name: match[1]!, deployment_branch_policy: body.deployment_branch_policy, can_admins_bypass: body.can_admins_bypass,
      protection_rules: body.reviewers === undefined ? [] : [{ type: "required_reviewers", prevent_self_review: body.prevent_self_review === true, reviewers: body.reviewers.map((reviewer) => ({ type: reviewer.type, reviewer: { id: reviewer.id } })) }] };
    fake.objects.set(request.path, stored);
    return { status: 200, body: stored };
  });
  for (const repository of SOURCES.settings.repositories) {
    const base = `/repos/${ORG}/${repository.name}`;
    fake.objects.set(base, { name: repository.name });
    fake.collection(`${base}/rulesets`, [], "id", { source_type: "Repository" });
    fake.collection(`${base}/labels`, [], "name");
    fake.collection(`${base}/autolinks`, [], "id");
  }
  projectGithub(fake);
  // Every context the declarations require has reported on the trunk's main.
  fake.reportChecks(ORG, REPO, SETTINGS.p0RequiredChecks.map((check) => check.context));
  return fake;
}

test("the whole declaration set plans, applies in order and converges: zero drift on the second plan", async () => {
  const fake = wholeGithub();
  const context = contextOf(fake);
  const objects = forgeDeclarations(SOURCES);
  const plan = await forgePlan(context, objects, SOURCES.settings.retired);
  assert.equal(plan.complete, true, JSON.stringify(plan.entries.filter((planned) => planned.action === "refused")));
  assert.ok(plan.counts.create > 30, `a fresh organisation is mostly creates (${String(plan.counts.create)})`);
  const outcome = await forgeApply(context, objects, SOURCES.settings.retired);
  assert.deepEqual(outcome.verification.drift, [], JSON.stringify(outcome.verification.drift));
  assert.equal(outcome.verified, true);
  assert.equal(outcome.verification.counts.unchanged, objects.length);
  // The baseline was created as an organisation ruleset, the agent ruleset with the agent App's id.
  const agentRuleset = (fake.objects.get(`/repos/${ORG}/${REPO}/rulesets`) as { name: string; bypass_actors: { actor_id: number }[] }[]).find((ruleset) => ruleset.name === "agent-branches");
  assert.equal(agentRuleset?.bypass_actors[0]?.actor_id, 1000);
  assert.ok((fake.objects.get(`/orgs/${ORG}/rulesets`) as { name: string }[]).some((ruleset) => ruleset.name === "baseline"));
  // Idempotent: a third plan makes no write and finds nothing.
  const writes = fake.requests.filter((request) => request.method !== "GET" && request.path !== "/graphql").length;
  const again = await forgePlan(context, objects, SOURCES.settings.retired);
  assert.deepEqual(again.drift, []);
  assert.equal(fake.requests.filter((request) => request.method !== "GET" && request.path !== "/graphql").length, writes);
});

const TRUNK_REFS = { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } };

/** A trunk whose repository ruleset holds the review rules today, and the declarations that move them into the org baseline. */
function movingFixture() {
  const fake = fakeGithub();
  /** The repository's kind as GitHub holds it (a test changes it to plant a mismatch). */
  const live = { kind: "trunk" };
  fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
  const checks = [{ context: "CI", integration_id: 15368 }];
  const review = { type: "pull_request", parameters: { required_approving_review_count: 0, dismiss_stale_reviews_on_push: true, require_code_owner_review: false, require_last_push_approval: false, required_review_thread_resolution: true, allowed_merge_methods: ["merge"] } };
  const status = { type: "required_status_checks", parameters: { strict_required_status_checks_policy: false, do_not_enforce_on_create: false, required_status_checks: checks } };
  fake.collection(`/repos/${ORG}/${REPO}/rulesets`, [{ name: "trunk", source_type: "Repository", target: "branch", enforcement: "active", bypass_actors: [], conditions: TRUNK_REFS, rules: [{ type: "deletion" }, review, status] }], "id", { source_type: "Repository" });
  fake.collection(`/orgs/${ORG}/rulesets`, [], "id", { source_type: "Organization" });
  fake.route("GET", /^\/repos\/[^/]+\/[^/]+\/properties\/values$/u, () => ({ status: 200, body: [{ property_name: "kind", value: live.kind }] }));
  // The context the baseline requires has reported on the trunk's main (a check nobody runs is never required).
  fake.reportChecks(ORG, REPO, ["CI"]);
  const objects: ForgeObject[] = [
    object("custom-property-values", "kind", { kind: "trunk" }),
    object("org-ruleset", "baseline", { name: "baseline", target: "branch", enforcement: "active", bypass_actors: [], rules: [{ type: "deletion" }, review, status],
      conditions: { repository_property: { include: [{ name: "kind", property_values: ["trunk"] }], exclude: [] }, ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] } } }, { kind: "org" }),
    object("ruleset", "trunk", { name: "trunk", target: "branch", enforcement: "active", bypass_actors: [], conditions: TRUNK_REFS, rules: [{ type: "deletion" }] }),
  ];
  return { fake, objects, live };
}

test("a required check is added only once it has reported on main: an unreported one refuses the plan by name, and nothing is written", async () => {
  const { fake, objects } = movingFixture();
  const context = contextOf(fake);
  // The baseline would also require "Commit records", which has never reported on the trunk's main ("CI" has).
  const withRecords = objects.map((declared) => declared.kind !== "org-ruleset" ? declared : {
    ...declared,
    desired: { ...(declared.desired as Record<string, unknown>), rules: ((declared.desired as { rules: { type: string; parameters?: Record<string, unknown> }[] }).rules).map((rule) => rule.type !== "required_status_checks" ? rule
      : { ...rule, parameters: { ...rule.parameters, required_status_checks: [...(rule.parameters!.required_status_checks as unknown[]), { context: "Commit records", integration_id: 15368 }] } }) },
  });
  const refused = entry(await forgePlan(context, withRecords, []), "org-ruleset", "baseline");
  assert.equal(refused.action, "refused");
  assert.equal(refused.code, "forge_required_check_unreported");
  assert.match(refused.message ?? "", /"Commit records \(integration 15368\)"/u);
  assert.doesNotMatch(refused.message ?? "", /"CI/u, "a context that reported is not named");
  const written = fake.requests.filter((request) => request.method !== "GET").length;
  await assert.rejects(forgeApply(context, withRecords, []), (error: unknown) => isForgeError(error, "forge_plan_incomplete"));
  assert.equal(fake.requests.filter((request) => request.method !== "GET").length, written, "nothing was written");
  // Matched by name AND the declared App: a same-named check run from another App, or a commit status of that name, is not it.
  fake.reportChecks(ORG, REPO, ["CI", "Commit records"], { appId: 999 });
  assert.match(entry(await forgePlan(context, withRecords, []), "org-ruleset", "baseline").message ?? "", /"Commit records \(integration 15368\)"/u, "another App's check");
  fake.reportChecks(ORG, REPO, ["CI"], { statuses: ["Commit records"] });
  assert.equal(entry(await forgePlan(context, withRecords, []), "org-ruleset", "baseline").code, "forge_required_check_unreported", "a status cannot stand for an integration's check");
  // Once it has reported on main from GitHub Actions, the same declaration plans.
  fake.reportChecks(ORG, REPO, ["CI", "Commit records"]);
  assert.equal(entry(await forgePlan(context, withRecords, []), "org-ruleset", "baseline").action, "create");
});

test("barrier 1, tighten first: the baseline is created and read back BEFORE the repository rules move out; a move needs no acknowledgement", async () => {
  const { fake, objects } = movingFixture();
  const context = contextOf(fake);
  const plan = await forgePlan(context, objects, []);
  const trunk = entry(plan, "ruleset", "trunk");
  assert.deepEqual([...trunk.loosening!].sort(), ["removes rule pull_request", "removes rule required_status_checks"]);
  assert.equal(trunk.moved, true, "every removed rule is carried by the baseline for this repository's kind");
  const outcome = await forgeApply(context, objects, []);
  assert.deepEqual(outcome.movedLoosening, [`ruleset:${REPO}:trunk`]);
  const writes = fake.requests.map((request, index) => ({ request, index })).filter(({ request }) => request.method !== "GET");
  const baselineWrite = writes.find(({ request }) => request.method === "POST" && request.path === `/orgs/${ORG}/rulesets`)!.index;
  const trunkWrite = writes.find(({ request }) => request.method === "PUT" && request.path.startsWith(`/repos/${ORG}/${REPO}/rulesets/`))!.index;
  assert.ok(baselineWrite < trunkWrite, "the baseline is written first");
  assert.ok(fake.requests.slice(baselineWrite + 1, trunkWrite).some((request) => request.method === "GET" && request.path.startsWith(`/orgs/${ORG}/rulesets`)), "and read back before the trunk is weakened");
  assert.deepEqual(outcome.verification.drift, []);
});

test("barrier 2, the read-back: a baseline that does not hold what was declared stops the apply before anything is loosened", async () => {
  const { fake, objects } = movingFixture();
  // GitHub stores the baseline without its review rule (a plan limit, an API quirk): the read-back must catch it.
  fake.route("POST", new RegExp(`^/orgs/${ORG}/rulesets$`, "u"), (request) => {
    const body = request.body as { rules: { type: string }[] };
    // It drops `deletion`, a rule no move relies on: only the read-back of the whole declared baseline can see it.
    const stored = { ...body, id: 9001, source_type: "Organization", rules: body.rules.filter((rule) => rule.type !== "deletion") };
    (fake.objects.get(`/orgs/${ORG}/rulesets`) as unknown[]).push(stored);
    fake.objects.set(`/orgs/${ORG}/rulesets/9001`, stored);
    return { status: 201, body: stored };
  });
  await assert.rejects(forgeApply(contextOf(fake), objects, []), (error: unknown) => isForgeError(error, "forge_tighten_unverified"));
  assert.ok(!fake.requests.some((request) => request.method === "PUT" && request.path.startsWith(`/repos/${ORG}/${REPO}/rulesets/`)), "the trunk kept its rules");
});

test("barrier 3, acknowledgement: a weakening that is not a move is refused before anything is written, and applies only with its id", async () => {
  const { fake, objects } = movingFixture();
  // The trunk also drops `deletion`, which the baseline does carry, and gains a bypass actor, which nothing excuses.
  const weakened = objects.map((candidate) => candidate.kind === "ruleset" ? { ...candidate, desired: { ...(candidate.desired as object), bypass_actors: [{ actor_id: 5, actor_type: "Integration", bypass_mode: "always" }] } } : candidate);
  const context = contextOf(fake);
  const plan = await forgePlan(context, weakened, []);
  assert.equal(entry(plan, "ruleset", "trunk").moved, false);
  assert.ok(entry(plan, "ruleset", "trunk").loosening!.some((reason) => reason.startsWith("adds bypass")));
  await assert.rejects(forgeApply(context, weakened, []), (error: unknown) => isForgeError(error, "forge_loosening_unacknowledged") && error.message.includes(`ruleset:${REPO}:trunk`));
  assert.ok(!fake.requests.some((request) => request.method !== "GET"), "nothing was written, the baseline included");
  const outcome = await forgeApply(context, weakened, [], new Set([`ruleset:${REPO}:trunk`]));
  assert.equal(outcome.acceptedLoosening[0]?.id, `ruleset:${REPO}:trunk`);
  // The classifier, directly: tightening and neutral changes are not loosenings (near misses).
  assert.deepEqual(looseningOf("ruleset", { enforcement: "active", rules: [{ type: "deletion" }, { type: "creation" }] }, { enforcement: "active", rules: [{ type: "deletion" }] }), []);
  assert.deepEqual(looseningOf("actions-permissions", { sha_pinning_required: true, allowed_actions: "selected" }, { sha_pinning_required: false, allowed_actions: "all" }), []);
  assert.deepEqual(looseningOf("actions-permissions", { sha_pinning_required: false, allowed_actions: "all" }, { sha_pinning_required: true, allowed_actions: "selected" }), ['allowed_actions "selected" -> "all"', "sha_pinning_required true -> false"]);
  assert.deepEqual(looseningOf("security-configuration", { secret_scanning: "disabled" }, { secret_scanning: "enabled" }), ['secret_scanning "enabled" -> "disabled"']);
});

test("barrier 4, the move's premises are READ FROM GITHUB: a repository whose live kind is not the baseline's keeps its rules, whatever the declarations say", async () => {
  const { fake, objects, live } = movingFixture();
  // The probe's case: the repository's live kind is `tool`, and GitHub answers the PATCH that sets `trunk` without changing it.
  live.kind = "tool";
  fake.route("PATCH", /^\/repos\/[^/]+\/[^/]+\/properties\/values$/u, () => ({ status: 204 }));
  const context = contextOf(fake);
  const plan = await forgePlan(context, objects, []);
  assert.equal(entry(plan, "ruleset", "trunk").moved, true, "by the declarations, the move holds");
  assert.deepEqual(entry(plan, "custom-property-values", "kind").loosening, ['kind "tool" -> "trunk"'], "changing a set kind is not proven stricter");
  await assert.rejects(forgeApply(context, objects, [], new Set([`custom-property-values:${REPO}:kind`])),
    (error: unknown) => isForgeError(error, "forge_tighten_unverified") && /does not include kind tool/u.test(error.message) && error.message.includes(`ruleset:${REPO}:trunk`));
  assert.ok(fake.requests.some((request) => request.method === "PATCH" && request.path.endsWith("/properties/values")), "the acknowledged kind change was sent");
  assert.ok(!fake.requests.some((request) => request.method === "PUT" && request.path.startsWith(`/repos/${ORG}/${REPO}/rulesets/`)), "the trunk kept its rules: main is never left unprotected");
});

test("barrier 5, the live baseline must carry what moves: a baseline rule weaker than the one leaving the repository stops the move", async () => {
  const { fake, objects } = movingFixture();
  // The baseline already exists on GitHub exactly as declared, but declared with ONE approval fewer than the trunk has today.
  const trunkToday = (fake.objects.get(`/repos/${ORG}/${REPO}/rulesets`) as { rules: { type: string; parameters?: Record<string, unknown> }[] }[])[0]!;
  trunkToday.rules = trunkToday.rules.map((rule) => rule.type === "pull_request" ? { ...rule, parameters: { ...rule.parameters, required_approving_review_count: 1 } } : rule);
  const context = contextOf(fake);
  const plan = await forgePlan(context, objects, []);
  assert.equal(entry(plan, "ruleset", "trunk").moved, false, "the declared baseline asks fewer approvals: not a move");
  await assert.rejects(forgeApply(context, objects, []), (error: unknown) => isForgeError(error, "forge_loosening_unacknowledged"));
  assert.ok(!fake.requests.some((request) => request.method !== "GET"), "nothing was written");
});

test("the strictness order is TOTAL: what is not proven stricter or equal is a loosening, named", () => {
  const checks = (...entries: unknown[]) => ({ type: "required_status_checks", parameters: { strict_required_status_checks_policy: true, do_not_enforce_on_create: false, required_status_checks: entries } });
  const ruleset = (conditions: unknown, ...rules: unknown[]) => ({ name: "trunk", target: "branch", enforcement: "active", bypass_actors: [], conditions, rules });
  const ci = { context: "CI", integration_id: 15368 };
  const live = ruleset(TRUNK_REFS, checks(ci));
  // The three weakenings a list of known ones missed: a conditions retarget, a lost integration_id, strict turned off.
  assert.deepEqual(looseningOf("ruleset", ruleset({ ref_name: { include: ["refs/heads/other"], exclude: [] } }, checks(ci)), live), [
    'narrows condition ref_name: {"exclude":[],"include":["~DEFAULT_BRANCH"]} -> {"exclude":[],"include":["refs/heads/other"]}',
  ]);
  assert.deepEqual(looseningOf("ruleset", ruleset(TRUNK_REFS, checks({ context: "CI" })), live), [
    'weakens rule required_status_checks: required_status_checks [{"context":"CI","integration_id":15368}] -> [{"context":"CI"}]',
    'drops required check {"context":"CI","integration_id":15368}',
  ]);
  const notStrict = checks(ci);
  (notStrict.parameters as Record<string, unknown>).strict_required_status_checks_policy = false;
  assert.deepEqual(looseningOf("ruleset", ruleset(TRUNK_REFS, notStrict), live), ["weakens rule required_status_checks: strict_required_status_checks_policy true -> false"]);
  // A field or parameter nobody ordered is unproven, so it is a loosening; a condition GitHub added that the order does not know, too.
  assert.deepEqual(looseningOf("ruleset", ruleset(TRUNK_REFS, { type: "merge_queue", parameters: { max_entries_to_merge: 4 } }), ruleset(TRUNK_REFS, { type: "merge_queue", parameters: { max_entries_to_merge: 5 } })), ["weakens rule merge_queue: max_entries_to_merge 5 -> 4"]);
  assert.deepEqual(looseningOf("ruleset", ruleset({ ...TRUNK_REFS, repository_id: { repository_ids: [2] } }, checks(ci)), ruleset({ ...TRUNK_REFS, repository_id: { repository_ids: [1] } }, checks(ci))), ['narrows condition repository_id: {"repository_ids":[1]} -> {"repository_ids":[2]}']);
  assert.deepEqual(looseningOf("actions-workflow", { default_workflow_permissions: "read", new_field: 1 }, { default_workflow_permissions: "read", new_field: 2 }), ["new_field 2 -> 1"]);
  // A replacing write resets what it omits: an environment that drops its reviewers loosens.
  assert.deepEqual(looseningOf("environment", { can_admins_bypass: false }, { can_admins_bypass: false, reviewers: [{ type: "User", id: 99 }] }), ['reviewers [{"id":99,"type":"User"}] -> null']);
  assert.deepEqual(looseningOf("ruleset", { ...live, enforcement: "evaluate" }, live), ["enforcement off"]);
  assert.deepEqual(looseningOf("ruleset", { ...live, enforcement: "evaluate" }, { ...live, enforcement: "disabled" }), [], "evaluate is stricter than disabled");
  // Near misses: wider refs, an extra check, strict on, a new rule, a neutral setting, a kind set where none was: none weakens.
  assert.deepEqual(looseningOf("ruleset", ruleset({ ref_name: { include: ["~ALL"], exclude: [] } }, checks(ci, { context: "More" }), { type: "deletion" }), live), []);
  assert.deepEqual(looseningOf("repository-settings", { has_wiki: true, allow_auto_merge: true }, { has_wiki: false, allow_auto_merge: false }), []);
  assert.deepEqual(looseningOf("custom-property-values", { kind: "trunk" }, {}), []);
  assert.deepEqual(looseningOf("label", { color: "000000" }, { color: "ffffff" }), [], "a label guards nothing");
});

test("a move's premises, one by one: each unmet one is named, and only a baseline that carries every moved rule at least as strictly holds", () => {
  const review = { type: "pull_request", parameters: { required_approving_review_count: 1, dismiss_stale_reviews_on_push: true } };
  const repo = { name: "trunk", target: "branch", enforcement: "active", bypass_actors: [{ actor_id: 7, actor_type: "Integration", bypass_mode: "always" }], conditions: TRUNK_REFS, rules: [{ type: "deletion" }, review] };
  const baseline = { name: "baseline", target: "branch", enforcement: "active", bypass_actors: [] as unknown[],
    conditions: { repository_property: { include: [{ name: "kind", property_values: ["trunk"] }], exclude: [] as unknown[] }, ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] as unknown[] } },
    rules: [{ type: "deletion" }, review] };
  const reasons = ["removes rule pull_request"];
  assert.deepEqual(movedPremisesUnmet(reasons, repo, baseline, "trunk"), [], "the positive control holds");
  const unmet = (changed: Record<string, unknown>, kind = "trunk", why = reasons) => movedPremisesUnmet(why, repo, { ...baseline, ...changed }, kind);
  const named = (found: readonly string[], pattern: RegExp) => assert.ok(found.length === 1 && pattern.test(found[0]!), JSON.stringify(found));
  named(unmet({ enforcement: "evaluate" }), /enforcement is "evaluate"/u);
  named(unmet({ target: "tag" }), /baseline targets "tag"/u);
  named(unmet({ conditions: { ...baseline.conditions, repository_name: { include: ["x"], exclude: [] } } }), /conditions a move cannot judge: repository_name/u);
  named(unmet({}, "tool"), /does not include kind tool/u);
  named(movedPremisesUnmet(reasons, repo, baseline, undefined), /no kind property/u);
  named(unmet({ conditions: { ...baseline.conditions, repository_property: { include: [{ name: "kind", property_values: ["trunk"] }, { name: "team", property_values: ["x"] }], exclude: [] } } }), /does not include kind trunk/u);
  named(unmet({ conditions: { ...baseline.conditions, repository_property: { include: [{ name: "kind", property_values: ["trunk"] }], exclude: [{ name: "kind", property_values: ["x"] }] } } }), /excludes repositories/u);
  named(unmet({ conditions: { ...baseline.conditions, ref_name: { include: ["~DEFAULT_BRANCH"], exclude: ["refs/heads/x"] } } }), /excludes refs/u);
  named(unmet({ conditions: { ...baseline.conditions, ref_name: { include: ["refs/heads/other"], exclude: [] } } }), /does not cover the refs/u);
  named(unmet({ bypass_actors: [{ actor_id: 8, actor_type: "Integration", bypass_mode: "always" }] }), /lets \{"actor_id":8,"actor_type":"Integration","bypass_mode":"always"\} bypass/u);
  named(unmet({}, "trunk", ["adds bypass {}"]), /is not a rule a baseline carries/u);
  named(unmet({ rules: [{ type: "deletion" }] }), /has no pull_request rule/u);
  named(unmet({ rules: [{ type: "deletion" }, { type: "pull_request", parameters: { required_approving_review_count: 0, dismiss_stale_reviews_on_push: true } }] }), /pull_request rule is weaker: weakens rule pull_request: required_approving_review_count 1 -> 0/u);
  named(movedPremisesUnmet(reasons, { ...repo, rules: [{ type: "deletion" }] }, baseline, "trunk"), /has no pull_request rule to move/u);
  named(movedPremisesUnmet(reasons, { ...repo, conditions: {} }, baseline, "trunk"), /names no refs/u);
  // Near misses that hold: `~ALL` covers any ref, and the baseline's bypass actor is one the ruleset already has.
  assert.deepEqual(unmet({ conditions: { ...baseline.conditions, ref_name: { include: ["~ALL"], exclude: [] } }, bypass_actors: [repo.bypass_actors[0]] }), []);
});

test("the CLI door: plan, audit and apply through runForgeCli, a stale tree and a malformed request refused before GitHub is asked, a loosening accepted by its flag", async () => {
  // A checkout of its own: the community sources the generated files read, and those files generated for the test section.
  const top = createTempDir("forge-cli-");
  execFileSync("git", ["init", "-q"], { cwd: top });
  mkdirSync(join(top, "docs/community"), { recursive: true });
  for (const file of ["intake.json", "labels.json", "roles.json"]) copyFileSync(join(import.meta.dirname, "../../../docs/community", file), join(top, "docs/community", file));
  // The lockfiles the section's Dependabot entries name (`/` and `/engine`), tracked.
  mkdirSync(join(top, "engine"));
  for (const lockfile of ["package-lock.json", "engine/package-lock.json"]) writeFileSync(join(top, lockfile), "{}\n");
  // One workflow (the section declares the github-actions ecosystem), pinning one third-party action.
  mkdirSync(join(top, ".github/workflows"), { recursive: true });
  writeFileSync(join(top, ".github/workflows/ci.yml"), "on: push\njobs:\n  scan:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: ossf/scorecard-action@0123456789abcdef0123456789abcdef01234567\n");
  execFileSync("git", ["add", "package-lock.json", "engine/package-lock.json", ".github/workflows/ci.yml"], { cwd: top });
  syncForgeFiles(top, forgeFileSources(top, SETTINGS), true);
  const fake = wholeGithub();
  const wiring = { settings: () => SETTINGS, endpoint: () => fake.endpoint(), keyHome: () => temporaryKeyHome(), maintainerCli: () => assert.fail("plan, apply and audit never run gh"), appsPage: () => assert.fail("plan, apply and audit serve no page") };
  const progress: string[] = [];
  const run = (...argv: string[]) => runForgeCli(top, argv, (line) => progress.push(line), wiring);
  const variable = "FORGE_CLI_TEST_TOKEN";
  process.env[variable] = fake.userToken("maintainer");
  try {
    const writes = () => fake.requests.filter((request) => request.method !== "GET" && request.path !== "/graphql").length;
    // Malformed: no credential, two, a bad variable name, an acknowledgement outside apply. Refused typed, nothing asked.
    for (const argv of [["plan"], ["plan", "--token-env", variable, "--token-stdin"], ["plan", "--token-env", "lower-case"], ["audit", "--accept-loosening", "ruleset:x:y", "--token-env", variable], ["settle"]]) {
      await assert.rejects(run(...argv), (error: unknown) => isForgeError(error, "forge_usage"), argv.join(" "));
    }
    assert.equal(fake.requests.length, 0, "a malformed request never reaches GitHub");
    const planned = await run("plan", "--token-env", variable);
    assert.equal(planned.result.status, "pass");
    assert.ok((planned.result.result as { counts: { create: number } }).counts.create > 30);
    assert.equal((await run("audit", "--token-env", variable)).result.status, "fail", "a fresh organisation is drift");
    assert.equal(writes(), 0, "plan and audit write nothing");
    const applied = await run("apply", "--token-env", variable);
    assert.equal(applied.result.status, "pass");
    assert.deepEqual((applied.result.result as { verification: { drift: unknown[] } }).verification.drift, []);
    assert.equal((await run("audit", "--token-env", variable)).result.status, "pass");
    // A retired ruleset reappears: the apply refuses until its id is accepted by the flag, and the receipt names it.
    (fake.objects.get(`/repos/${ORG}/${REPO}/rulesets`) as Record<string, unknown>[]).push({ id: 4242, name: "protect-release-tags", source_type: "Repository", target: "tag", enforcement: "active", rules: [] });
    fake.objects.set(`/repos/${ORG}/${REPO}/rulesets/4242`, (fake.objects.get(`/repos/${ORG}/${REPO}/rulesets`) as Record<string, unknown>[]).at(-1));
    await assert.rejects(run("apply", "--token-env", variable), (error: unknown) => isForgeError(error, "forge_loosening_unacknowledged"));
    const accepted = await run("apply", "--accept-loosening", `ruleset:${REPO}:protect-release-tags`, "--token-env", variable);
    assert.equal(accepted.result.status, "pass");
    assert.deepEqual((accepted.result.result as { acceptedLoosening: { id: string }[] }).acceptedLoosening.map((entry) => entry.id), [`ruleset:${REPO}:protect-release-tags`]);
    // A planted drift the apply cannot remove (a write GitHub answers but ignores): the apply's verdict is its post-apply audit, so it FAILS.
    fake.route("PATCH", /^\/repos\/[^/]+\/[^/]+\/labels\/[^/]+$/u, () => ({ status: 200, body: {} }));
    const label = (fake.objects.get(`/repos/${ORG}/${REPO}/labels`) as Record<string, unknown>[]).find((candidate) => candidate.name === "area:engine")!;
    label.color = "000000";
    const unconverged = await run("apply", "--token-env", variable);
    assert.equal(unconverged.result.status, "fail");
    const verdict = unconverged.result.result as { verified: boolean; verification: { drift: { action: string; key: string }[] } };
    assert.equal(verdict.verified, false);
    assert.deepEqual(verdict.verification.drift.map((drift) => `${drift.action} ${drift.key}`), ["update area:engine"]);
    // The Apps verbs go through the same wiring: the manifests check reads the wired section, and apps create asks the
    // WIRED gh (here a recording one): not logged in is refused typed; logged in but without the door's environment too.
    assert.equal((await run("apps", "manifests", "--check")).result.status, "pass");
    const ghCalls: string[][] = [];
    const recordingGh = (answer: (args: readonly string[]) => Readonly<{ status: number; stdout?: string; stderr?: string }>) => (settings: typeof SETTINGS) => maintainerCli(settings.webUrl, settings.maintainerCli, async (args) => {
      ghCalls.push([...args]);
      const reply = answer(args);
      return { status: reply.status, stdout: reply.stdout ?? "", stderr: reply.stderr ?? "", missing: false, ending: "exited" as const };
    });
    const notLoggedIn = { ...wiring, maintainerCli: recordingGh(() => ({ status: 1, stderr: "not logged in" })) };
    await assert.rejects(runForgeCli(top, ["apps", "create"], () => {}, notLoggedIn), (error: unknown) => isForgeError(error, "forge_maintainer_cli_failed"));
    assert.deepEqual(ghCalls.map((args) => args.slice(0, 2).join(" ")), ["auth status"], "the wired gh, and nothing else, was asked");
    const noDoor = { ...wiring, maintainerCli: recordingGh((args) => args[0] === "auth" ? { status: 0 } : { status: 1, stderr: "gh: Not Found (HTTP 404)" }) };
    await assert.rejects(runForgeCli(top, ["apps", "create"], () => {}, noDoor), (error: unknown) => isForgeError(error, "forge_environment_missing") && error.message.includes(REPO));
    // Every input of apps create is the WIRED one: a section whose trunk has a name the configuration never uses, the
    // wired endpoint and key home handed to the page (recorded, not served), and the wired gh asked about that trunk.
    const wiredSettings = { ...SETTINGS, repositories: SETTINGS.repositories.map((repository) => repository.kind === "trunk" ? { ...repository, name: "wired-trunk" } : repository) };
    const wiredEndpoint = fake.endpoint();
    const wiredKeyHome = temporaryKeyHome();
    let handed: Readonly<{ settings: unknown; endpoint: unknown; keyHome: unknown }> | undefined;
    ghCalls.length = 0;
    const allWired = {
      ...wiring,
      settings: () => wiredSettings,
      endpoint: () => wiredEndpoint,
      keyHome: () => wiredKeyHome,
      maintainerCli: recordingGh((args) => args[0] === "auth" ? { status: 0 } : { status: 0, stdout: `${String(args[3]).split("/").at(-1)}\n` }),
      appsPage: async (options: Readonly<{ settings: unknown; endpoint: unknown; keyHome: unknown }>) => {
        handed = options;
        return { url: "http://127.0.0.1:1/?t=recorded", done: Promise.resolve({ created: [], pending: [] }), close: async () => {} };
      },
    };
    const created = await runForgeCli(top, ["apps", "create"], () => {}, allWired);
    assert.equal(created.result.status, "pass");
    assert.ok(ghCalls.some((args) => args.includes("repos/LLM-4-People/wired-trunk/environments/door")), JSON.stringify(ghCalls));
    assert.ok(!ghCalls.some((args) => args.some((arg) => arg.includes(REPO))), "the configured trunk is never asked about");
    assert.equal(handed?.settings, wiredSettings, "the page gets the wired section");
    assert.equal(handed?.endpoint, wiredEndpoint, "the page gets the wired endpoint");
    assert.equal(handed?.keyHome, wiredKeyHome, "the page gets the wired key home");
    // And a bypass of the wired gh cannot hang: under test the real gh is refused at once, typed.
    await assert.rejects(maintainerCli(SETTINGS.webUrl, SETTINGS.maintainerCli).ready(), (error: unknown) => isForgeError(error, "forge_maintainer_cli_failed") && error.facts.underTest === true);
    // A hand edit of a generated file: refused before the credential is read or GitHub is asked.
    writeFileSync(join(top, `.github/forge/label/${REPO}.area_ci.json`), "{}\n");
    const asked = fake.requests.length;
    await assert.rejects(run("plan", "--token-env", variable), (error: unknown) => isForgeError(error, "forge_declaration_invalid") && error.message.includes(`label/${REPO}.area_ci.json`));
    assert.equal(fake.requests.length, asked);
  } finally {
    delete process.env[variable];
  }
});

/** A stateful Pages API for `repository` on the fake: GitHub's answers, its domain verification and its certificate. */
function pagesApi(fake: FakeGithub, repository: string, world: { domainState: string; certificate: string | null; restore?: "ignored" | "fails" }) {
  const path = `/repos/${ORG}/${repository}/pages`;
  let site: Record<string, unknown> | undefined;
  const answer = () => site === undefined ? { status: 404, body: { message: "Not Found" } } : { status: 200, body: { ...site, ...(typeof site.cname === "string" ? { protected_domain_state: world.domainState, https_certificate: world.certificate === null ? null : { state: world.certificate } } : { protected_domain_state: null }) } };
  // One fixed pattern for every repository's Pages endpoint; each route answers only its own exact path (no pattern built from a name).
  const pages = /^\/repos\/[^/]+\/[^/]+\/pages$/u;
  fake.route("GET", pages, (request) => request.path === path ? answer() : undefined);
  fake.route("POST", pages, (request) => {
    if (request.path !== path) return undefined;
    const body = request.body as Record<string, unknown>;
    site = { build_type: body.build_type, ...(body.source === undefined ? {} : { source: body.source }), cname: null, https_enforced: true };
    return { status: 201, body: site };
  });
  fake.route("PUT", pages, (request) => {
    if (request.path !== path) return undefined;
    const body = request.body as Record<string, unknown>;
    if (site === undefined) return { status: 404, body: { message: "Not Found" } };
    // A restore (the domain put back to what it was before) that GitHub ignores, or refuses.
    const restoring = Object.keys(body).length === 1 && "cname" in body && body.cname !== site.cname;
    if (restoring && typeof site.cname === "string" && world.restore === "ignored") return { status: 204 };
    if (restoring && typeof site.cname === "string" && world.restore === "fails") return { status: 500, body: { message: "Server Error" } };
    if ("cname" in body && body.cname !== site.cname) site = { ...site, cname: body.cname, https_enforced: body.cname === null ? site.https_enforced : false };
    if ("https_enforced" in body) {
      if (typeof site.cname === "string" && world.certificate !== "approved") return { status: 404, body: { message: "The certificate does not exist yet" } };
      site = { ...site, https_enforced: body.https_enforced };
    }
    for (const field of ["build_type", "source"]) if (field in body) site = { ...site, [field]: body[field] };
    return { status: 204 };
  });
  return { set: (value: Record<string, unknown>) => { site = value; }, get: () => site };
}

test("a Pages site (W2): created built its declared way; a custom domain set, its HTTPS pending until the certificate is approved (never drift, never a failure), then enforced", async () => {
  const fake = fakeGithub();
  fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
  const world = { domainState: "verified", certificate: "new" };
  const proving = pagesApi(fake, "forge-proving-ground", world);
  const trunk = pagesApi(fake, REPO, world);
  trunk.set({ build_type: "workflow", cname: null, https_enforced: true });
  const objects = [
    object("pages", "forge-proving-ground", { build_type: "workflow", cname: null, https_enforced: true }, { kind: "repo", repository: "forge-proving-ground" }),
    object("pages", REPO, { build_type: "workflow", cname: "bridlewise.llm4people.dev", https_enforced: true }),
  ];
  const context = contextOf(fake);
  const plan = await forgePlan(context, objects, []);
  assert.equal(entry(plan, "pages", "forge-proving-ground").action, "create");
  assert.deepEqual(entry(plan, "pages", REPO).differences, ["/cname"], "the trunk's plan: cname null → host");
  const outcome = await forgeApply(context, objects, []);
  // The proving ground: POST, then PUT (build_type under workflow), then HTTPS.
  const provingWrites = fake.requests.filter((request) => request.path === `/repos/${ORG}/forge-proving-ground/pages` && request.method !== "GET");
  assert.deepEqual(provingWrites.map((request) => [request.method, request.body]), [["POST", { build_type: "workflow" }], ["PUT", { build_type: "workflow", cname: null }], ["PUT", { https_enforced: true }]]);
  assert.equal(proving.get()?.https_enforced, true);
  // The trunk: its domain set and verified; HTTPS waits for the certificate, reported pending, and the apply verified.
  assert.equal(trunk.get()?.cname, "bridlewise.llm4people.dev");
  assert.equal(outcome.verified, true, "a pending certificate is not drift");
  const waiting = entry(await forgePlan(context, objects, []), "pages", REPO);
  assert.equal(waiting.action, "pending");
  assert.match(waiting.pending?.[0] ?? "", /https_enforced: the certificate for bridlewise\.llm4people\.dev is new/u);
  // The certificate approved: HTTPS is enforced on the next apply, and nothing is left.
  world.certificate = "approved";
  assert.deepEqual(entry(await forgePlan(context, objects, []), "pages", REPO).differences, ["/https_enforced"]);
  await forgeApply(context, objects, []);
  assert.equal(entry(await forgePlan(context, objects, []), "pages", REPO).action, "unchanged");
});

test("a custom domain GitHub does not hold as verified is refused, typed, and the previous domain restored; the organisation site's domain is strictly none", async () => {
  const fake = fakeGithub();
  fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
  const world: { domainState: string; certificate: string | null } = { domainState: "unverified", certificate: "new" };
  const trunk = pagesApi(fake, REPO, world);
  trunk.set({ build_type: "workflow", cname: null, https_enforced: true });
  const declared = [object("pages", REPO, { build_type: "workflow", cname: "bridlewise.llm4people.dev", https_enforced: true })];
  await assert.rejects(forgeApply(contextOf(fake), declared, []), (error: unknown) => isForgeError(error, "forge_pages_domain_unverified") && /bridlewise\.llm4people\.dev/u.test(error.message));
  assert.equal(trunk.get()?.cname, null, "the previous domain (none) is restored");
  // The organisation site: a VERIFIED domain set on it is drift whose removal is a named loosening, never a quiet change.
  const orgSite = pagesApi(fake, "LLM-4-People.github.io", { domainState: "verified", certificate: "approved" });
  orgSite.set({ build_type: "legacy", source: { branch: "main", path: "/" }, cname: "someone.example", https_enforced: true });
  const site = entry(await forgePlan(contextOf(fake), [object("pages", "LLM-4-People.github.io", { build_type: "legacy", source: { branch: "main", path: "/" }, cname: null, https_enforced: true }, { kind: "repo", repository: "LLM-4-People.github.io" })], []), "pages", "LLM-4-People.github.io");
  assert.deepEqual(site.differences, ["/cname"]);
  assert.ok((site.loosening ?? []).length > 0, "removing a domain is a loosening the plan names");
});

test("a custom domain a site HOLDS unverified is a typed refusal in plan and audit, even when it is the declared one, never unchanged", async () => {
  const fake = fakeGithub();
  fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
  const trunk = pagesApi(fake, REPO, { domainState: "unverified", certificate: "approved" });
  trunk.set({ build_type: "workflow", cname: "bridlewise.llm4people.dev", https_enforced: true });
  const declared = [object("pages", REPO, { build_type: "workflow", cname: "bridlewise.llm4people.dev", https_enforced: true })];
  const plan = await forgePlan(contextOf(fake), declared, []);
  assert.equal(entry(plan, "pages", REPO).action, "refused");
  assert.equal(entry(plan, "pages", REPO).code, "forge_pages_domain_unverified");
  assert.ok(plan.drift.some((drifted) => drifted.kind === "pages"), "the audit fails on it");
  assert.equal(plan.complete, false, "an apply refuses before any write");
});

test("a restore that fails or does not hold is a loud typed failure, never a quiet refusal that leaves the unverified domain", async () => {
  for (const restore of ["ignored", "fails"] as const) {
    const fake = fakeGithub();
    fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
    const trunk = pagesApi(fake, REPO, { domainState: "unverified", certificate: "new", restore });
    trunk.set({ build_type: "workflow", cname: null, https_enforced: true });
    const declared = [object("pages", REPO, { build_type: "workflow", cname: "bridlewise.llm4people.dev", https_enforced: true })];
    await assert.rejects(forgeApply(contextOf(fake), declared, []), (error: unknown) => isForgeError(error, "forge_pages_domain_restore_failed") && error.forgeClass === "integrity", restore);
    // What GitHub now holds is refused by every later plan and audit, too.
    assert.equal(entry(await forgePlan(contextOf(fake), declared, []), "pages", REPO).code, "forge_pages_domain_unverified", restore);
  }
});

test("only a certificate GitHub is still issuing leaves HTTPS pending; a failed, revoked or absent one is a typed refusal that fails the audit", async () => {
  for (const [certificate, expected] of [
    ["authorization_pending", "pending"], ["issued", "pending"], ["approved", "unchanged"],
    ["errored", "refused"], ["bad_authz", "refused"], ["authorization_revoked", "refused"], ["destroy_pending", "refused"], ["dns_changed", "refused"], [null, "refused"],
  ] as const) {
    const fake = fakeGithub();
    fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
    const trunk = pagesApi(fake, REPO, { domainState: "verified", certificate });
    trunk.set({ build_type: "workflow", cname: "bridlewise.llm4people.dev", https_enforced: certificate === "approved" });
    const plan = await forgePlan(contextOf(fake), [object("pages", REPO, { build_type: "workflow", cname: "bridlewise.llm4people.dev", https_enforced: true })], []);
    const planned = entry(plan, "pages", REPO);
    assert.equal(planned.action, expected, String(certificate));
    if (expected === "refused") {
      assert.equal(planned.code, "forge_pages_certificate_failed", String(certificate));
      assert.ok(plan.drift.length > 0, `${String(certificate)}: the audit fails`);
    } else {
      assert.equal(plan.drift.length, 0, String(certificate));
    }
  }
});

test("an App installed on a repository: added to its installation when missing; an App the organisation does not have is refused, typed", async () => {
  const fake = fakeGithub();
  fake.objects.set(`/repos/${ORG}/LLM-4-People.github.io`, { name: "LLM-4-People.github.io" });
  const repositories: string[] = [REPO];
  fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 1, installations: [{ id: 73, app_id: 1003, app_slug: "bridlewise-publisher", repository_selection: "selected" }] });
  fake.route("GET", /^\/user\/installations\/73\/repositories$/u, () => ({ status: 200, body: { total_count: repositories.length, repositories: repositories.map((name) => ({ name })) } }));
  fake.route("PUT", /^\/user\/installations\/73\/repositories\/(\d+)$/u, () => { repositories.push("LLM-4-People.github.io"); return { status: 204 }; });
  const installed = object("app-installation", "publisher", { installed: true }, { kind: "repo", repository: "LLM-4-People.github.io" });
  const context = contextOf(fake);
  assert.deepEqual(entry(await forgePlan(context, [installed], []), "app-installation", "publisher").differences, ["/installed"]);
  await forgeApply(context, [installed], []);
  assert.ok(fake.requests.some((request) => request.method === "PUT" && /^\/user\/installations\/73\/repositories\/\d+$/u.test(request.path)));
  assert.equal(entry(await forgePlan(context, [installed], []), "app-installation", "publisher").action, "unchanged");
  // No publisher installation on the organisation at all: refused, typed.
  fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
  const refused = entry(await forgePlan(context, [installed], []), "app-installation", "publisher");
  assert.equal(refused.code, "forge_app_installation_missing");
});
test("the public configuration GitHub holds (advanced_security enabled, read back as both features on) plans no loosening: Code Security stays on, and only declared tightenings differ", async () => {
  const fake = fakeGithub();
  fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
  // GitHub's answer for the live public configuration, as the 2026-10-28 apply left it (configuration 288622).
  const live = {
    id: 288622, name: "bridlewise-baseline", description: "GENERATED by harness sync from engine/src/workflow/forge/declarations.ts", advanced_security: "enabled", code_security: null, secret_protection: null,
    code_scanning_default_setup: "not_set", code_scanning_default_setup_options: { runner_label: null, runner_type: "not_set" },
    code_scanning_delegated_alert_dismissal: "disabled", dependabot_alerts: "enabled", dependabot_delegated_alert_dismissal: "disabled",
    dependabot_security_updates: "enabled", dependency_graph: "enabled", dependency_graph_autosubmit_action: "disabled",
    enforcement: "enforced", private_vulnerability_reporting: "enabled", secret_scanning: "enabled",
    secret_scanning_delegated_alert_dismissal: "disabled", secret_scanning_delegated_bypass: "disabled", secret_scanning_extended_metadata: "disabled",
    secret_scanning_generic_secrets: "disabled", secret_scanning_generic_secrets_push_protection: "disabled", secret_scanning_non_provider_patterns: "disabled",
    secret_scanning_push_protection: "enabled", secret_scanning_validity_checks: "disabled",
  };
  fake.collection(`/orgs/${ORG}/code-security/configurations`, [live], "id");
  const declared = forgeDeclarations(SOURCES).find((entry) => entry.kind === "security-configuration" && entry.key === "bridlewise-baseline")!;
  const planned = entry(await forgePlan(contextOf(fake), [declared], []), "security-configuration", "bridlewise-baseline");
  assert.equal(planned.loosening, undefined, `no loosening: ${JSON.stringify(planned.loosening)}`);
  assert.ok(!(planned.differences ?? []).includes("/code_security"), "Code Security on, as GitHub holds it");
  assert.ok(!(planned.differences ?? []).includes("/secret_protection"));
  // What differs is declared work only: default setup pinned disabled, and Secret Protection's refinements turned on.
  for (const difference of planned.differences ?? []) {
    assert.ok(difference === "/code_scanning_default_setup" || difference.startsWith("/secret_scanning_"), difference);
  }
});

test("a label renamed only in case is the declared label: the plan updates its spelling through new_name, never creates it (GitHub would answer 422) nor lists it unmanaged", async () => {
  const fake = fakeGithub();
  const path = `/repos/${ORG}/${REPO}/labels`;
  fake.collection(path, [{ name: "Good First Issue", color: "5fc78e", description: "Small" }, { name: "Bug", color: "d73a4a", description: "" }], "name");
  const patches: { path: string; body: unknown }[] = [];
  fake.route("PATCH", /^\/repos\/[^/]+\/[^/]+\/labels\/([^/]+)$/u, (request, match) => {
    patches.push({ path: request.path, body: request.body });
    const labels = fake.objects.get(path) as Record<string, unknown>[];
    const live = labels.find((label) => label.name === match[1])!;
    const { new_name: newName, ...fields } = request.body as Record<string, unknown>;
    Object.assign(live, fields, newName === undefined ? {} : { name: newName });
    return { status: 200, body: live };
  });
  fake.route("POST", /^\/repos\/[^/]+\/[^/]+\/labels$/u, (request) => {
    const name = String((request.body as { name: string }).name);
    const taken = (fake.objects.get(path) as Record<string, unknown>[]).some((label) => String(label.name).toLowerCase() === name.toLowerCase());
    return taken ? { status: 422, body: { message: "Validation Failed", errors: [{ code: "already_exists" }] } } : { status: 201, body: {} };
  });
  const context = contextOf(fake);
  const objects = [object("label", "good first issue", { name: "good first issue", color: "5fc78e", description: "Small" })];
  const plan = await forgePlan(context, objects, []);
  const renamed = entry(plan, "label", "good first issue");
  assert.equal(renamed.action, "update");
  assert.deepEqual(renamed.differences, ["/name"]);
  assert.ok(!plan.entries.some((candidate) => candidate.action === "unmanaged" && candidate.key === "Good First Issue"), "the live spelling is the declared label, never an unmanaged one");
  assert.equal(entry(plan, "label", "Bug").action, "unmanaged", "a label no declaration matches in any case is still listed");
  const outcome = await forgeApply(context, objects, []);
  assert.deepEqual(patches, [{ path: `${path}/Good First Issue`, body: { color: "5fc78e", description: "Small", new_name: "good first issue" } }], "one PATCH on the live spelling, renaming through new_name");
  assert.ok(!fake.requests.some((request) => request.method === "POST" && request.path === path), "no create GitHub would refuse");
  assert.ok(outcome.verification.entries.filter((verified) => verified.kind === "label" && verified.action !== "unmanaged").every((verified) => verified.action === "unchanged"), "the rename converges");
});

test("a repository setting the organisation enforces: a contradicting declaration is refused at PLAN time, and a field GitHub locks (commit sign-off) is never written, even unchanged", async () => {
  const world = (orgSignoff: boolean | undefined): FakeGithub => {
    const fake = fakeGithub();
    fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
    fake.objects.set(`/orgs/${ORG}`, { login: ORG, ...(orgSignoff === undefined ? {} : { web_commit_signoff_required: orgSignoff }) });
    fake.objects.set(`/repos/${ORG}/${REPO}`, { name: REPO, merge_commit_title: "MERGE_MESSAGE", web_commit_signoff_required: true });
    // GitHub refuses ANY repository write of the field while the organisation enforces it (2026-10-28, request 45ED:218A39).
    fake.route("PATCH", new RegExp(`^/repos/${ORG}/${REPO}$`, "u"), (request) => {
      const enforced = (fake.objects.get(`/orgs/${ORG}`) as Record<string, unknown>).web_commit_signoff_required === true;
      return enforced && "web_commit_signoff_required" in (request.body as object) ? { status: 422, body: { message: "Commit signoff is enforced by the organization and cannot be disabled" } } : undefined;
    });
    return fake;
  };
  const settings = (signoff: boolean): ForgeObject => object("repository-settings", REPO, { merge_commit_title: "PR_TITLE", web_commit_signoff_required: signoff });
  // Enforced by the organisation, declared true: planned without the field, written without it, and the apply verifies.
  const enforced = world(true);
  const planned = entry(await forgePlan(contextOf(enforced), [settings(true)], []), "repository-settings", REPO);
  assert.deepEqual(planned.differences, ["/merge_commit_title"]);
  const outcome = await forgeApply(contextOf(enforced), [settings(true)], []);
  assert.equal(outcome.verified, true);
  const patch = enforced.requests.find((request) => request.method === "PATCH" && request.path === `/repos/${ORG}/${REPO}`);
  assert.ok(patch !== undefined && !("web_commit_signoff_required" in (patch.body as object)), "the locked field is never sent");
  // Declared against the organisation: refused at plan time, typed, and an apply writes nothing.
  const contradicted = world(true);
  const refused = entry(await forgePlan(contextOf(contradicted), [settings(false)], []), "repository-settings", REPO);
  assert.equal(refused.code, "forge_org_policy_contradicted");
  assert.match(refused.message ?? "", /web_commit_signoff_required false \(the organisation's web_commit_signoff_required is true\)/u);
  await assert.rejects(forgeApply(contextOf(contradicted), [settings(false)], []), (error: unknown) => isForgeError(error, "forge_plan_incomplete"));
  assert.ok(!contradicted.requests.some((request) => request.method !== "GET"), "nothing written");
  // The organisation does not enforce it YET, but the declared org settings do: the apply turns it on first, so the
  // repository write leaves the field out too.
  const turnedOn = world(false);
  const objects = [object("org-settings", ORG, { web_commit_signoff_required: true }, { kind: "org" }), settings(true)];
  await forgeApply(contextOf(turnedOn), objects, []);
  const repositoryPatch = turnedOn.requests.find((request) => request.method === "PATCH" && request.path === `/repos/${ORG}/${REPO}`);
  assert.ok(repositoryPatch !== undefined && !("web_commit_signoff_required" in (repositoryPatch.body as object)));
});

test("every organisation policy over a declared repository setting is judged at plan time: a weaker repository value is refused, an equal or stricter one passes", async () => {
  const cases: readonly (readonly [string, ForgeObject["kind"], Record<string, unknown>, string, Record<string, unknown>, boolean])[] = [
    ["Actions off", "actions-permissions", { enabled: true }, "actions/permissions", { enabled_repositories: "none" }, true],
    ["an allowed-actions value the forge does not know", "actions-permissions", { allowed_actions: "selected" }, "actions/permissions", { allowed_actions: "enterprise_only" }, true],
    ["a fork-approval value the forge does not know", "actions-fork-approval", { approval_policy: "first_time_contributors" }, "actions/permissions/fork-pr-contributor-approval", { approval_policy: "new_policy" }, true],
    ["all actions under selected", "actions-permissions", { allowed_actions: "all" }, "actions/permissions", { allowed_actions: "selected" }, true],
    ["selected actions under all", "actions-permissions", { allowed_actions: "selected" }, "actions/permissions", { allowed_actions: "all" }, false],
    ["no SHA pinning under pinning", "actions-permissions", { sha_pinning_required: false }, "actions/permissions", { sha_pinning_required: true }, true],
    ["SHA pinning under none", "actions-permissions", { sha_pinning_required: true }, "actions/permissions", { sha_pinning_required: false }, false],
    ["a write token under read", "actions-workflow", { default_workflow_permissions: "write" }, "actions/permissions/workflow", { default_workflow_permissions: "read" }, true],
    ["approving under no approving", "actions-workflow", { can_approve_pull_request_reviews: true }, "actions/permissions/workflow", { can_approve_pull_request_reviews: false }, true],
    ["read under read", "actions-workflow", { default_workflow_permissions: "read", can_approve_pull_request_reviews: false }, "actions/permissions/workflow", { default_workflow_permissions: "read", can_approve_pull_request_reviews: false }, false],
    ["a weaker fork approval", "actions-fork-approval", { approval_policy: "first_time_contributors_new_to_github" }, "actions/permissions/fork-pr-contributor-approval", { approval_policy: "first_time_contributors" }, true],
    ["a stricter fork approval", "actions-fork-approval", { approval_policy: "all_external_contributors" }, "actions/permissions/fork-pr-contributor-approval", { approval_policy: "first_time_contributors" }, false],
    ["mutable releases under enforcement", "immutable-releases", { enabled: false }, "settings/immutable-releases", { enforced_repositories: "all" }, true],
    ["immutable releases under none", "immutable-releases", { enabled: true }, "settings/immutable-releases", { enforced_repositories: "none" }, false],
  ];
  for (const [name, kind, desired, orgPath, orgAnswer, refusedExpected] of cases) {
    const fake = fakeGithub();
    fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
    fake.objects.set(`/orgs/${ORG}/${orgPath}`, orgAnswer);
    const planned = entry(await forgePlan(contextOf(fake), [object(kind, REPO, desired)], []), kind, REPO);
    assert.equal(planned.code === "forge_org_policy_contradicted", refusedExpected, `${name}: ${planned.action} ${planned.code ?? ""}`);
  }
  // Actions enabled for SELECTED repositories only: a repository outside the selection with Actions declared on is refused.
  for (const [selection, refusedExpected] of [[[REPO, "other"], false], [["other"], true]] as const) {
    const fake = fakeGithub();
    fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
    fake.objects.set(`/orgs/${ORG}/actions/permissions`, { enabled_repositories: "selected", allowed_actions: "all" });
    fake.objects.set(`/orgs/${ORG}/actions/permissions/repositories`, { total_count: selection.length, repositories: selection.map((name) => ({ name })) });
    const planned = entry(await forgePlan(contextOf(fake), [object("actions-permissions", REPO, { enabled: true })], []), "actions-permissions", REPO);
    assert.equal(planned.code === "forge_org_policy_contradicted", refusedExpected, selection.join(","));
  }
});

test("only an enablement still in progress is deferred: any other write error (a 422, a 409 whose states read settled) surfaces at once, and no later object is written", async () => {
  for (const failure of ["422", "409 settled"] as const) {
    const fake = fakeGithub();
    fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
    fake.collection(`/orgs/${ORG}/code-security/configurations`, [{ id: 31, name: "baseline", secret_scanning: "disabled" }], "id");
    fake.route("GET", /^\/orgs\/[^/]+\/code-security\/configurations\/31\/repositories$/u, () => ({ status: 200, body: [{ status: "enforced", repository: { id: 7, name: REPO } }] }));
    fake.route("PATCH", /^\/orgs\/[^/]+\/code-security\/configurations\/31$/u, () => (failure === "422"
      ? { status: 422, body: { message: "Validation Failed" } }
      : { status: 409, body: { message: "Conflict" } }));
    const later: string[] = [];
    fake.route("PUT", /\/immutable-releases$/u, () => { later.push("written"); return undefined; });
    const objects = [
      object("security-configuration", "baseline", { name: "baseline", secret_scanning: "enabled" }, { kind: "org" }),
      object("immutable-releases", REPO, { enabled: true }),
    ];
    await assert.rejects(forgeApply(contextOf(fake), objects, []), (error: unknown) => isForgeError(error, failure === "422" ? "github_validation_failed" : "github_conflict"), failure);
    assert.deepEqual(later, [], `${failure}: surfaced at once, never deferred past a later write`);
  }
});

test("a security configuration GitHub is still rolling out is deferred past the other writes and continued only once its attachments read settled; still in progress, the run stops typed and retryable", async () => {
  for (const settles of [true, false]) {
    const fake = fakeGithub();
    fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
    fake.collection(`/orgs/${ORG}/code-security/configurations`, [{ id: 31, name: "baseline", code_security: "disabled", secret_protection: "disabled", secret_scanning: "disabled" }], "id");
    let status = "updating";
    const order: string[] = [];
    fake.route("GET", /^\/orgs\/[^/]+\/code-security\/configurations\/31\/repositories$/u, () => ({ status: 200, body: [{ status, repository: { id: 7, name: REPO } }] }));
    fake.route("PATCH", /^\/orgs\/[^/]+\/code-security\/configurations\/31$/u, () => { order.push("configuration"); return undefined; });
    // Another object's write: by then GitHub has (or has not) finished the rollout.
    fake.route("PUT", /\/immutable-releases$/u, () => { order.push("other"); if (settles) status = "enforced"; return undefined; });
    const objects = [
      object("security-configuration", "baseline", { name: "baseline", secret_scanning: "enabled" }, { kind: "org" }),
      object("immutable-releases", REPO, { enabled: true }),
    ];
    if (settles) {
      await forgeApply(contextOf(fake), objects, []);
      assert.deepEqual(order, ["other", "configuration"], "deferred past the other writes, then written once settled");
    } else {
      await assert.rejects(forgeApply(contextOf(fake), objects, []), (error: unknown) => isForgeError(error, "forge_security_enablement_in_progress") && error.forgeClass === "budget" && error.retryable && new RegExp(REPO, "u").test(error.message));
      assert.deepEqual(order, ["other"], "the configuration is never written while its rollout is in progress");
    }
  }
});

test("a 409 on a security configuration is judged by the attachment states read right after it: an enablement in progress is the typed refusal, any other conflict stays GitHub's", async () => {
  for (const rollingOut of [true, false]) {
    const fake = fakeGithub();
    fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
    fake.collection(`/orgs/${ORG}/code-security/configurations`, [{ id: 31, name: "baseline", secret_scanning: "disabled" }], "id");
    let status = "enforced";
    fake.route("GET", /^\/orgs\/[^/]+\/code-security\/configurations\/31\/repositories$/u, () => ({ status: 200, body: [{ status, repository: { id: 7, name: REPO } }] }));
    fake.route("PATCH", /^\/orgs\/[^/]+\/code-security\/configurations\/31$/u, () => { if (rollingOut) status = "updating"; return { status: 409, body: { message: "Another enablement event is in progress" } }; });
    const objects = [object("security-configuration", "baseline", { name: "baseline", secret_scanning: "enabled" }, { kind: "org" })];
    await assert.rejects(forgeApply(contextOf(fake), objects, []), (error: unknown) => isForgeError(error, rollingOut ? "forge_security_enablement_in_progress" : "github_conflict"), String(rollingOut));
  }
});

test("a ruleset GitHub answers with its defaults omitted reads as declared; a real non-default value for each normalised field still shows as a difference", async () => {
  // As declared: GitHub's stored shape, every omitted default explicit (the declarations run the same normaliser).
  const baseline = rulesetWithGithubDefaults({
    name: "baseline", target: "branch", enforcement: "active", bypass_actors: [],
    conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] }, repository_property: { include: [{ name: "kind", property_values: ["trunk"] }], exclude: [] } },
    rules: [{ type: "pull_request", parameters: { allowed_merge_methods: ["merge"], required_approving_review_count: 0, required_reviewers: [] } }],
  });
  const ledger = rulesetWithGithubDefaults({ name: "ledger", target: "branch", enforcement: "active", bypass_actors: [], rules: [{ type: "update", parameters: {} }] });
  const policy = rulesetWithGithubDefaults({ name: "content-policy", target: "push", enforcement: "active", bypass_actors: [], rules: [
    { type: "max_file_size", parameters: { max_file_size: 10 } }, { type: "file_path_restriction", parameters: { restricted_file_paths: ["**/secrets/**"] } },
  ] });
  assert.deepEqual((baseline.conditions.repository_property.include[0] as Record<string, unknown>).source, "custom", "declared explicitly");
  // GitHub's answers (2026-10-29, live): nothing for a disabled dismissal restriction or a false update_allows_fetch_and_merge, the
  // property's source named, ignored_file_paths added as [], and conditions null on a repository ruleset that has none.
  const githubAnswer = (overrides: Readonly<{ dismissal?: unknown; source?: string; fetchAndMerge?: boolean; ignored?: readonly string[] }> = {}) => ({
    baseline: { id: 1, source_type: "Organization", name: "baseline", target: "branch", enforcement: "active", bypass_actors: [],
      conditions: { ref_name: { include: ["~DEFAULT_BRANCH"], exclude: [] }, repository_property: { include: [{ name: "kind", source: overrides.source ?? "custom", property_values: ["trunk"] }], exclude: [] } },
      rules: [{ type: "pull_request", parameters: { allowed_merge_methods: ["merge"], required_approving_review_count: 0, required_reviewers: [], ...(overrides.dismissal === undefined ? {} : { dismissal_restriction: overrides.dismissal }) } }] },
    ledger: { id: 2, source_type: "Repository", name: "ledger", target: "branch", enforcement: "active", bypass_actors: [], conditions: null,
      rules: [overrides.fetchAndMerge === undefined ? { type: "update" } : { type: "update", parameters: { update_allows_fetch_and_merge: overrides.fetchAndMerge } }] },
    policy: { id: 3, source_type: "Repository", name: "content-policy", target: "push", enforcement: "active", bypass_actors: [], conditions: null, rules: [
      { type: "max_file_size", parameters: { max_file_size: 10, ignored_file_paths: overrides.ignored ?? [] } },
      { type: "file_path_restriction", parameters: { restricted_file_paths: ["**/secrets/**"], ignored_file_paths: [] } },
    ] },
  });
  const planOf = async (answer: ReturnType<typeof githubAnswer>) => {
    const fake = fakeGithub();
    fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
    fake.collection(`/orgs/${ORG}/rulesets`, [answer.baseline], "id", { source_type: "Organization" });
    fake.collection(`/repos/${ORG}/${REPO}/rulesets`, [answer.ledger, answer.policy], "id", { source_type: "Repository" });
    return forgePlan(contextOf(fake), [
      object("org-ruleset", "baseline", baseline, { kind: "org" }),
      object("ruleset", "ledger", ledger),
      object("ruleset", "content-policy", policy),
    ], []);
  };
  const asGithubAnswers = await planOf(githubAnswer());
  for (const [kind, key] of [["org-ruleset", "baseline"], ["ruleset", "ledger"], ["ruleset", "content-policy"]] as const) {
    const planned = entry(asGithubAnswers, kind, key);
    assert.equal(planned.action, "unchanged", `${key}: ${JSON.stringify(planned.differences)} ${JSON.stringify(planned.loosening)}`);
  }
  // A REAL difference still shows, field by field.
  for (const [overrides, kind, key] of [
    [{ dismissal: { enabled: true, allowed_actors: [{ actor_id: 9, actor_type: "Team" }] } }, "org-ruleset", "baseline"],
    [{ source: "system" }, "org-ruleset", "baseline"],
    [{ fetchAndMerge: true }, "ruleset", "ledger"],
    [{ ignored: ["docs/**"] }, "ruleset", "content-policy"],
  ] as const) {
    const planned = entry(await planOf(githubAnswer(overrides)), kind, key);
    assert.equal(planned.action, "update", JSON.stringify(overrides));
  }
});

test("a DECLARED non-default value survives the ruleset normaliser and plans an update against GitHub's default, never overwritten by it", async () => {
  const restricted = { enabled: true, allowed_actors: [{ actor_id: 9, actor_type: "Team" }] };
  const declared = rulesetWithGithubDefaults({
    name: "baseline", target: "branch", enforcement: "active", bypass_actors: [],
    rules: [{ type: "pull_request", parameters: { required_approving_review_count: 0, dismissal_restriction: restricted } }],
  });
  const policy = rulesetWithGithubDefaults({ name: "content-policy", target: "push", enforcement: "active", bypass_actors: [], rules: [
    { type: "max_file_size", parameters: { max_file_size: 10, ignored_file_paths: ["docs/**"] } },
  ] });
  const ledger = rulesetWithGithubDefaults({ name: "ledger", target: "branch", enforcement: "active", bypass_actors: [], rules: [{ type: "update", parameters: { update_allows_fetch_and_merge: true } }] });
  // The declaration keeps what it names.
  assert.deepEqual(declared.rules[0]!.parameters.dismissal_restriction, restricted);
  assert.deepEqual(policy.rules[0]!.parameters.ignored_file_paths, ["docs/**"]);
  assert.equal(ledger.rules[0]!.parameters.update_allows_fetch_and_merge, true);
  // GitHub holding the defaults (each omitted, as it answers them): every one plans an update toward the declared value.
  const fake = fakeGithub();
  fake.objects.set(`/orgs/${ORG}/installations`, { total_count: 0, installations: [] });
  fake.collection(`/orgs/${ORG}/rulesets`, [{ id: 1, source_type: "Organization", name: "baseline", target: "branch", enforcement: "active", bypass_actors: [], rules: [{ type: "pull_request", parameters: { required_approving_review_count: 0 } }] }], "id", { source_type: "Organization" });
  fake.collection(`/repos/${ORG}/${REPO}/rulesets`, [
    { id: 2, source_type: "Repository", name: "content-policy", target: "push", enforcement: "active", bypass_actors: [], conditions: null, rules: [{ type: "max_file_size", parameters: { max_file_size: 10, ignored_file_paths: [] } }] },
    { id: 3, source_type: "Repository", name: "ledger", target: "branch", enforcement: "active", bypass_actors: [], conditions: null, rules: [{ type: "update" }] },
  ], "id", { source_type: "Repository" });
  const plan = await forgePlan(contextOf(fake), [object("org-ruleset", "baseline", declared, { kind: "org" }), object("ruleset", "content-policy", policy), object("ruleset", "ledger", ledger)], []);
  for (const [kind, key] of [["org-ruleset", "baseline"], ["ruleset", "content-policy"], ["ruleset", "ledger"]] as const) {
    assert.equal(entry(plan, kind, key).action, "update", key);
  }
});
