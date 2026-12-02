/**
 * Shared native Project reader/protocol boundaries, through the existing real
 * ForgeClient and the SAME extracted c2b Project provider used by Store tests.
 * These source controls do not duplicate a pager, decoder or HTTP implementation.
 */
import assert from "node:assert/strict";
import test from "node:test";

import { isForgeError } from "../../src/workflow/forge/codes.ts";
import { memoryCredential } from "../../src/workflow/forge/credentials.ts";
import { githubClient } from "../../src/workflow/forge/github.ts";
import type { LiveContext } from "../../src/workflow/forge/live-state.ts";
import { readProjectItems, readProjectMembership, projectConnection, projectOrganization, projectIdentity, type ProjectItemsRead } from "../../src/workflow/forge/project-reads.ts";
import { fakeGithub } from "./fake-github.ts";
import { projectGithub } from "./fake-github-projects.ts";

const ORG = "owner", REPO = "repo";
function contextOf(fake: ReturnType<typeof fakeGithub>): LiveContext {
  return { client: githubClient(fake.endpoint(), memoryCredential("project-reader-fixture", fake.userToken("project-reader-fixture"))), organization: ORG, maxPages: 10 };
}

/** Arrange observations in the existing stateful Project provider, retaining its mutation oracle. */
function projectItemsFixture(itemCount = 3, valuesPerItem = 1) {
  const fake = fakeGithub();
  const fixture = projectGithub(fake, "populated");
  const context = contextOf(fake);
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
    try { return await readProjectItems({ ...context, maxPages }, fixture.project.id, fixture.project.title); }
    finally {
      assert.deepEqual(fixture.projects, before, "an observation cannot change board state, options, item history or views");
      assert.deepEqual(fixture.writes, [], "GraphQL mutations are writes");
      assert.ok(fake.requests.every((request) => request.path === "/graphql" && /^\s*query\b/u.test((request.body as { query: string }).query)));
    }
  };
  return { fake, fixture, read, context };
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

test("membership observation is complete without claiming unknown field values or reading them", async () => {
  const { fixture, context } = projectItemsFixture(2, 0);
  fixture.project.items[0]!.fieldValues = [{ __typename: "FutureProjectValue" }];
  const before = structuredClone(fixture.projects);
  const membership = await readProjectMembership(context, fixture.project.id, fixture.project.title);
  assert.equal(membership.items.exhausted, true);
  assert.equal(membership.semanticComplete, true);
  assert.equal(membership.failure, null);
  assert.equal(membership.items.nodes.length, 2);
  assert.ok(fixture.reads.every((read) => read.kind === "items"), "membership has no field-value dependency");
  const values = await readProjectItems(context, fixture.project.id, fixture.project.title);
  assert.equal(values.items.exhausted, true);
  assert.equal(values.semanticComplete, false, "the existing values API still exposes unsupported semantics honestly");
  assert.deepEqual(fixture.projects, before);
  assert.deepEqual(fixture.writes, []);
});


/** Drive the native exported discovery protocol through the SAME real client and
 * Project fixture. The shared owner alone traverses/validates connection pages. */
function nativeProjectDiscovery(world: ReturnType<typeof projectItemsFixture>, maxPages = 10) {
  const query = `query ProjectDiscovery($login: String!, $after: String) {
    organization(login: $login) { id projectsV2(first: 100, after: $after) {
      nodes { id title public owner { id } } pageInfo { hasNextPage endCursor }
    } }
  }`;
  const context = { client: world.context.client, organization: ORG, maxPages };
  return projectConnection(context, "fixture organization Projects", async (after) => {
    const data = await context.client.graphql<unknown>(query, { login: context.organization, after });
    return projectOrganization(data, "O_1").projectsV2;
  }, (node) => projectIdentity(node, "O_1"));
}

test("the shared native discovery boundary completes real pages and keeps the all-or-refuse configured bound", async () => {
  const world = projectItemsFixture(0, 0);
  world.fixture.projects.push({ ...structuredClone(world.fixture.project), id: "PVT_second", title: "Second Project" });
  world.fixture.controls.discoveryPageSize = 1;
  const before = structuredClone(world.fixture.projects);
  const projects = await nativeProjectDiscovery(world, 2);
  assert.deepEqual(projects.map((project) => [project.id, project.owner.id]), [["PVT_1", "O_1"], ["PVT_second", "O_1"]]);
  assert.equal(world.fixture.reads.filter((read) => read.kind === "discovery").length, 2);
  const reads = world.fixture.reads.length;
  await assert.rejects(nativeProjectDiscovery(world, 1), (error: unknown) => isForgeError(error, "forge_list_oversized"));
  assert.equal(world.fixture.reads.length - reads, 1, "a capped discovery never silently returns its validated first page as complete");
  assert.deepEqual(world.fixture.projects, before);
  assert.deepEqual(world.fixture.writes, []);
});

test("shared native connection and identity owners reject hostile pages/cursors/organization and Project identities without mutation", async () => {
  for (const defect of ["partial-page", "empty-next", "repeated-cursor", "duplicate-native-id", "organization", "project-owner", "project-shape"] as const) {
    const world = projectItemsFixture(0, 0);
    world.fixture.projects.push({ ...structuredClone(world.fixture.project), id: "PVT_second", title: "Second Project" });
    world.fixture.controls.discoveryPageSize = 1;
    const before = structuredClone(world.fixture.projects);
    world.fixture.controls.onRead = (read) => {
      if (read.kind !== "discovery") return;
      const info = read.connection.pageInfo as Record<string, unknown>;
      const nodes = read.connection.nodes as Record<string, unknown>[];
      if (defect === "partial-page") delete read.connection.nodes;
      if (defect === "empty-next") { read.connection.nodes = []; info.hasNextPage = true; }
      if (defect === "repeated-cursor" && read.after !== null) info.endCursor = "projects:1";
      if (defect === "duplicate-native-id" && read.after !== null) nodes[0]!.id = "PVT_1";
      if (defect === "organization") (read.data.organization as Record<string, unknown>).id = "O_foreign";
      if (defect === "project-owner") nodes[0]!.owner = { id: "O_foreign" };
      if (defect === "project-shape") nodes[0]!.public = "true";
    };
    await assert.rejects(nativeProjectDiscovery(world, 3), (error: unknown) => isForgeError(error, "github_response_invalid"));
    assert.deepEqual(world.fixture.projects, before, defect);
    assert.deepEqual(world.fixture.writes, [], defect);
    assert.ok(world.fake.requests.every((request) => request.path === "/graphql" && /^\s*query\b/u.test((request.body as { query: string }).query)), "the protocol/identity test sends no mutation or alternate transport");
  }
});
