/**
 * Native Project reads shared by schema reconciliation and membership projection.
 * One validated cursor/identity/content owner; every request uses the existing ForgeClient.
 * The LiveContext dependency is type-only and preserves its existing public owner.
 */
import { isPlainObject } from "../../shared/type-guards.ts";
import { deepFreeze } from "../../kernel/integrity.ts";
import { ForgeError, isForgeError, type ForgeCode } from "./codes.ts";
import type { LiveContext } from "./live-state.ts";

export type ProjectIdentity = Readonly<{ id: string; title: string; public: boolean; owner: Readonly<{ id: string }> }>;

/** A caller-visible connection, distinct from whether its values have supported semantics. */
type ProjectConnectionObservation<Node> = Readonly<{
  nodes: readonly Node[]; pageCount: number; endCursor: string | null; exhausted: boolean; failureCode: ForgeCode | null;
}>;

type ProjectConnectionRead<Node> = Readonly<{ observation: ProjectConnectionObservation<Node>; failure: ForgeError | null }>;

/** The one cursor protocol. Only complete validated pages enter an observation. */
async function observeProjectConnection<Node>(context: LiveContext, subject: string, load: (after: string | null) => Promise<unknown>, decode: (node: unknown) => Node, keysOf: (node: Node) => readonly string[]): Promise<ProjectConnectionRead<Node>> {
  if (!Number.isSafeInteger(context.maxPages) || context.maxPages < 1) throw new ForgeError("forge_request_invalid", "A Project connection requires a positive safe page bound.", { connection: subject });
  const nodes: Node[] = [], identities = new Set<string>(), cursors = new Set<string>();
  let after: string | null = null, pageCount = 0;
  try { for (let page = 0; page < context.maxPages; page++) {
    const connection = await load(after);
    if (!isPlainObject(connection) || !Array.isArray(connection.nodes) || !isPlainObject(connection.pageInfo) || typeof connection.pageInfo.hasNextPage !== "boolean") throw new ForgeError("github_response_invalid", `The ${subject} connection answered no complete page.`, { connection: subject, page: page + 1 });
    const { hasNextPage, endCursor } = connection.pageInfo;
    if (endCursor !== null && (typeof endCursor !== "string" || endCursor.length === 0)) throw new ForgeError("github_response_invalid", `The ${subject} connection answered an invalid cursor.`, { connection: subject, page: page + 1 });
    const current = connection.nodes.map(decode);
    const pageIdentities = new Set<string>();
    for (const node of current) {
      for (const key of keysOf(node)) {
        if (identities.has(key) || pageIdentities.has(key)) throw new ForgeError("github_response_invalid", `The ${subject} connection repeated a native identity.`, { connection: subject, page: page + 1 });
        pageIdentities.add(key);
      }
    }
    if (typeof endCursor === "string" && cursors.has(endCursor)) throw new ForgeError("github_response_invalid", `The ${subject} connection repeated a cursor.`, { connection: subject, page: page + 1 });
    if (hasNextPage && (current.length === 0 || typeof endCursor !== "string" || endCursor === after)) throw new ForgeError("github_response_invalid", `The ${subject} connection did not advance.`, { connection: subject, page: page + 1 });
    nodes.push(...current); for (const key of pageIdentities) identities.add(key);
    after = typeof endCursor === "string" ? endCursor : null; pageCount++;
    if (!hasNextPage) return { observation: { nodes, pageCount, endCursor: after, exhausted: true, failureCode: null }, failure: null };
    if (typeof endCursor === "string") cursors.add(endCursor);
  }
    throw new ForgeError("forge_list_oversized", `The ${subject} connection exceeds its configured page bound.`, { connection: subject, maxPages: context.maxPages });
  } catch (error) {
    if (!isForgeError(error)) throw error;
    return { observation: { nodes, pageCount, endCursor: after, exhausted: false, failureCode: error.forgeCode }, failure: error };
  }
}

/** Schema/discovery callers keep the original all-or-refuse contract and exact failure. */
export async function projectConnection<Node extends Readonly<{ id: string }>>(context: LiveContext, subject: string, load: (after: string | null) => Promise<unknown>, decode: (node: unknown) => Node): Promise<readonly Node[]> {
  const result = await observeProjectConnection(context, subject, load, decode, (node) => [node.id]);
  if (result.failure !== null) throw result.failure;
  return result.observation.nodes;
}

export function projectOrganization(data: unknown, expectedId?: string): Record<string, unknown> & Readonly<{ id: string }> {
  if (!isPlainObject(data) || !isPlainObject(data.organization) || typeof data.organization.id !== "string" || data.organization.id.length === 0 || (expectedId !== undefined && data.organization.id !== expectedId)) throw new ForgeError("github_response_invalid", "The Project organization answered no stable native identity.", {});
  return data.organization as Record<string, unknown> & Readonly<{ id: string }>;
}

export function projectIdentity(value: unknown, organizationId: string): ProjectIdentity {
  if (!isPlainObject(value) || typeof value.id !== "string" || value.id.length === 0 || typeof value.title !== "string" || value.title.length === 0 || typeof value.public !== "boolean" || !isPlainObject(value.owner) || value.owner.id !== organizationId) throw new ForgeError("github_response_invalid", "A Project answered malformed identity or belongs to another owner.", { organizationId });
  return { id: value.id, title: value.title, public: value.public, owner: { id: organizationId } };
}

type ProjectFieldIdentity = Readonly<{ id: string; name: string; dataType: string }>;
type ProjectItemContent =
  | Readonly<{ kind: "issue" | "pull-request"; id: string; number: number; title: string; url: string; repository: Readonly<{ id: string; nameWithOwner: string }> }>
  | Readonly<{ kind: "draft"; id: string; title: string }>
  | Readonly<{ kind: "redacted" | "unknown"; nativeType: string | null; reason: string }>;
type ProjectItemValue = Readonly<{
  kind: "text" | "number" | "date" | "single-select" | "iteration" | "unknown";
  nativeType: string | null; valueId: string | null; field: ProjectFieldIdentity | null;
  value: string | number | Readonly<Record<string, string | number | null>> | null; reason: string | null;
}>;
type ProjectItemRead = Readonly<{
  id: string; type: string; isArchived: boolean; content: ProjectItemContent;
  fieldValues: ProjectConnectionObservation<ProjectItemValue> & Readonly<{ notRead: boolean }>;
}>;
export type ProjectItemsRead = Readonly<{
  project: ProjectIdentity | null; items: ProjectConnectionObservation<ProjectItemRead>; semanticComplete: boolean;
}>;

const PROJECT_CONTENT_SELECTION = `content { __typename ... on DraftIssue { id title } ... on Issue { id number title url repository { id nameWithOwner } } ... on PullRequest { id number title url repository { id nameWithOwner } } }`;
const PROJECT_ITEM_SELECTION = `id type isArchived ${PROJECT_CONTENT_SELECTION}`;
const PROJECT_IDENTITY_SELECTION = `id title public owner { id }`;
const PROJECT_VALUE_FIELD_SELECTION = `field { ... on ProjectV2FieldCommon { id name dataType } }`;
const PROJECT_ITEMS_QUERY = `query ProjectItems($login: String!, $projectId: ID!, $after: String) { organization(login: $login) { id } node(id: $projectId) { __typename ... on ProjectV2 { ${PROJECT_IDENTITY_SELECTION} items(first: 100, after: $after, archivedStates: [ARCHIVED, NOT_ARCHIVED], query: "") { nodes { ${PROJECT_ITEM_SELECTION} } pageInfo { hasNextPage endCursor } } } } }`;
const PROJECT_ITEM_VALUES_QUERY = `query ProjectItemValues($login: String!, $itemId: ID!, $after: String) { organization(login: $login) { id } node(id: $itemId) { __typename ... on ProjectV2Item { ${PROJECT_ITEM_SELECTION} project { ${PROJECT_IDENTITY_SELECTION} } fieldValues(first: 100, after: $after) { nodes { __typename ... on ProjectV2ItemFieldValueCommon { id ${PROJECT_VALUE_FIELD_SELECTION} } ... on ProjectV2ItemFieldTextValue { text } ... on ProjectV2ItemFieldNumberValue { number } ... on ProjectV2ItemFieldDateValue { date } ... on ProjectV2ItemFieldSingleSelectValue { optionId name color description } ... on ProjectV2ItemFieldIterationValue { iterationId title startDate duration } ... on ProjectV2ItemFieldLabelValue { ${PROJECT_VALUE_FIELD_SELECTION} } ... on ProjectV2ItemFieldMilestoneValue { ${PROJECT_VALUE_FIELD_SELECTION} } ... on ProjectV2ItemFieldPullRequestValue { ${PROJECT_VALUE_FIELD_SELECTION} } ... on ProjectV2ItemFieldRepositoryValue { ${PROJECT_VALUE_FIELD_SELECTION} } ... on ProjectV2ItemFieldReviewerValue { ${PROJECT_VALUE_FIELD_SELECTION} } ... on ProjectV2ItemFieldUserValue { ${PROJECT_VALUE_FIELD_SELECTION} } } pageInfo { hasNextPage endCursor } } } } }`;

function projectReadInvalid(subject: string): never {
  throw new ForgeError("github_response_invalid", `The Project read answered malformed ${subject}.`, {});
}

function projectReadString(value: unknown, subject: string, empty = false): string {
  if (typeof value !== "string" || (!empty && value.length === 0)) return projectReadInvalid(subject);
  return value;
}

function projectReadNullableText(value: unknown, subject: string): string | null {
  return value === null ? null : projectReadString(value, subject, true);
}

function projectReadContent(value: unknown, itemType: string): ProjectItemContent {
  if (value === null) return { kind: itemType === "REDACTED" ? "redacted" : "unknown", nativeType: null, reason: "content-unavailable" };
  if (!isPlainObject(value)) return projectReadInvalid("item content");
  const nativeType = projectReadString(value.__typename, "content type");
  if (nativeType !== "DraftIssue" && nativeType !== "Issue" && nativeType !== "PullRequest") return { kind: "unknown", nativeType, reason: "unsupported-content-type" };
  const id = projectReadString(value.id, "content identity"), title = projectReadString(value.title, "content title", true);
  if (nativeType === "DraftIssue") return { kind: "draft", id, title };
  if (typeof value.number !== "number" || !Number.isSafeInteger(value.number) || value.number < 1 || !isPlainObject(value.repository)) return projectReadInvalid("content repository or number");
  return { kind: nativeType === "Issue" ? "issue" : "pull-request", id, title, number: value.number,
    url: projectReadString(value.url, "content URL"), repository: { id: projectReadString(value.repository.id, "repository identity"), nameWithOwner: projectReadString(value.repository.nameWithOwner, "repository name") } };
}

type ProjectItemIdentity = Omit<ProjectItemRead, "fieldValues">;

function projectReadItem(value: unknown): ProjectItemIdentity {
  if (!isPlainObject(value) || typeof value.isArchived !== "boolean") return projectReadInvalid("item");
  const id = projectReadString(value.id, "item identity"), type = projectReadString(value.type, "item type");
  const content = projectReadContent(value.content, type);
  const expected = type === "ISSUE" ? "issue" : type === "PULL_REQUEST" ? "pull-request" : type === "DRAFT_ISSUE" ? "draft" : null;
  if (expected !== null && content.kind !== "unknown" && content.kind !== expected) return projectReadInvalid("content/item type pairing");
  if (type === "REDACTED" && content.kind !== "redacted" && content.kind !== "unknown") return projectReadInvalid("redacted item content");
  if (expected === null && type !== "REDACTED") return { id, type, isArchived: value.isArchived, content: { kind: "unknown", nativeType: type, reason: "unsupported-item-type" } };
  return { id, type, isArchived: value.isArchived, content };
}

function projectReadValueIdentity(value: Record<string, unknown>): Readonly<{ nativeType: string; valueId: string | null; field: ProjectFieldIdentity | null }> {
  const nativeType = projectReadString(value.__typename, "field-value type");
  const valueId = "id" in value ? projectReadString(value.id, "field-value native identity") : null;
  if (!("field" in value)) return { nativeType, valueId, field: null };
  if (!isPlainObject(value.field)) return projectReadInvalid("field-value field");
  return { nativeType, valueId, field: { id: projectReadString(value.field.id, "field identity"), name: projectReadString(value.field.name, "field name"), dataType: projectReadString(value.field.dataType, "field data type") } };
}

function projectReadScalar(value: Record<string, unknown>, nativeType: string): (Pick<ProjectItemValue, "kind" | "value"> & Readonly<{ dataType: string }>) | null {
  if (nativeType === "ProjectV2ItemFieldTextValue") return { kind: "text", dataType: "TEXT", value: projectReadNullableText(value.text, "text value") };
  if (nativeType === "ProjectV2ItemFieldDateValue") return { kind: "date", dataType: "DATE", value: projectReadNullableText(value.date, "date value") };
  if (nativeType === "ProjectV2ItemFieldNumberValue") {
    if (value.number === null) return { kind: "number", dataType: "NUMBER", value: null };
    if (typeof value.number !== "number" || !Number.isFinite(value.number)) return projectReadInvalid("number value");
    return { kind: "number", dataType: "NUMBER", value: value.number };
  }
  if (nativeType === "ProjectV2ItemFieldSingleSelectValue") return { kind: "single-select", dataType: "SINGLE_SELECT", value: {
    optionId: value.optionId === null ? null : projectReadString(value.optionId, "option identity"), name: projectReadNullableText(value.name, "option name"),
    color: projectReadString(value.color, "option color"), description: projectReadNullableText(value.description, "option description") } };
  if (nativeType === "ProjectV2ItemFieldIterationValue") {
    if (typeof value.duration !== "number" || !Number.isSafeInteger(value.duration) || value.duration < 1) return projectReadInvalid("iteration duration");
    return { kind: "iteration", dataType: "ITERATION", value: { iterationId: projectReadString(value.iterationId, "iteration identity"), title: projectReadString(value.title, "iteration title", true), startDate: projectReadString(value.startDate, "iteration date"), duration: value.duration } };
  }
  return null;
}

function projectReadValue(value: unknown): ProjectItemValue {
  if (value === null) return { kind: "unknown", nativeType: null, valueId: null, field: null, value: null, reason: "value-unavailable" };
  if (!isPlainObject(value)) return projectReadInvalid("field value");
  const identity = projectReadValueIdentity(value), scalar = projectReadScalar(value, identity.nativeType);
  if (scalar === null) return { ...identity, kind: "unknown", value: null, reason: "unsupported-value-type" };
  if (identity.field === null || identity.valueId === null) return projectReadInvalid("known field-value identity");
  if (identity.field.dataType !== scalar.dataType) return projectReadInvalid("field-value data-type pairing");
  if (scalar.kind === "single-select" && isPlainObject(scalar.value) && (scalar.value.optionId === null || scalar.value.name === null)) return { ...identity, kind: "unknown", value: null, reason: "value-unavailable" };
  return { ...identity, kind: scalar.kind, value: scalar.value, reason: null };
}

function unreadProjectValues(failureCode: ForgeCode | null): ProjectItemRead["fieldValues"] {
  return { nodes: [], pageCount: 0, endCursor: null, exhausted: false, failureCode, notRead: true };
}

/** Membership identity without any ownership of an item's field values. */
export type ProjectMembershipRead = Readonly<{
  project: ProjectIdentity | null; items: ProjectConnectionObservation<ProjectItemIdentity>; semanticComplete: boolean;
  /** Preserve the original typed refusal for effect callers; the item-values read keeps its existing partial-result contract. */
  failure: ForgeError | null;
}>;

function checkedProjectReadIdentity(data: unknown, value: unknown, projectId: string, expectedTitle: string, previous: ProjectIdentity | null): ProjectIdentity {
  const organization = projectOrganization(data, previous?.owner.id);
  const current = projectIdentity(value, organization.id);
  if (current.id !== projectId || current.title !== expectedTitle || (previous !== null && current.public !== previous.public)) return projectReadInvalid("stable Project identity");
  return current;
}

/** The one all-archive membership observation, shared by values reads and projection writes. */
export async function readProjectMembership(context: LiveContext, projectId: string, expectedTitle: string): Promise<ProjectMembershipRead> {
  if (typeof projectId !== "string" || projectId.trim() !== projectId || projectId.length === 0 || typeof expectedTitle !== "string" || expectedTitle.length === 0) throw new ForgeError("forge_request_invalid", "A Project item read requires an explicit native ID and configured title.", {});
  let identity: ProjectIdentity | null = null;
  const membership = await observeProjectConnection(context, `Project ${projectId} items`, async (after) => {
    const data = await context.client.graphql<unknown>(PROJECT_ITEMS_QUERY, { login: context.organization, projectId, after });
    if (!isPlainObject(data) || !isPlainObject(data.node) || data.node.__typename !== "ProjectV2") return projectReadInvalid("Project item connection owner");
    identity = checkedProjectReadIdentity(data, data.node, projectId, expectedTitle, identity);
    return data.node.items;
  }, projectReadItem, (item) => [item.id]);
  const semanticComplete = membership.observation.exhausted && membership.observation.nodes.every((item) => item.content.kind !== "unknown" && item.content.kind !== "redacted");
  return Object.freeze({ ...deepFreeze({ project: identity, items: membership.observation, semanticComplete }), failure: membership.failure });
}

/**
 * Read caller-visible membership and independently exhaust each value connection.
 * This is a sequential observation, not an atomic board snapshot or Tasks adoption.
 * Unsupported nested values remain unknown; no inner collection is silently truncated.
 * See GitHub's ProjectV2Item/ProjectV2ItemFieldValue schema, https://docs.github.com/en/graphql/reference/projects.
 */
export async function readProjectItems(context: LiveContext, projectId: string, expectedTitle: string): Promise<ProjectItemsRead> {
  const membership = await readProjectMembership(context, projectId, expectedTitle);
  let identity = membership.project;
  const items: ProjectItemRead[] = [];
  let stopped: ForgeCode | null = membership.failure?.forgeCode ?? null;
  for (const item of membership.items.nodes) {
    if (stopped !== null) { items.push({ ...item, fieldValues: unreadProjectValues(stopped) }); continue; }
    const values = await observeProjectConnection(context, `Project ${projectId} item ${item.id} field values`, async (after) => {
      const data = await context.client.graphql<unknown>(PROJECT_ITEM_VALUES_QUERY, { login: context.organization, itemId: item.id, after });
      if (!isPlainObject(data) || !isPlainObject(data.node) || data.node.__typename !== "ProjectV2Item") return projectReadInvalid("field-value item owner");
      identity = checkedProjectReadIdentity(data, data.node.project, projectId, expectedTitle, identity);
      const current = projectReadItem(data.node);
      if (JSON.stringify(current) !== JSON.stringify(item)) return projectReadInvalid("stable field-value item identity");
      return data.node.fieldValues;
    }, projectReadValue, (value) => [
      // Validation domains preserve real IDs; these keys never become provider value IDs.
      ...(value.field === null ? [] : [`field:${value.field.id}`]),
      ...(value.valueId === null ? [] : [`value:${value.valueId}`]),
    ]);
    items.push({ ...item, fieldValues: { ...values.observation, notRead: false } });
    stopped = values.failure?.forgeCode ?? null;
  }
  const semanticComplete = membership.items.exhausted && items.every((item) => item.content.kind !== "unknown" && item.content.kind !== "redacted" && item.fieldValues.exhausted && item.fieldValues.nodes.every((value) => value.kind !== "unknown"));
  return deepFreeze({ project: identity, items: { ...membership.items, nodes: items }, semanticComplete });
}
