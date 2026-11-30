/**
 * THE GITHUB PROJECTION STORE — the projection store (`store.ts`) on the
 * forge port's client (`../port.ts` `ForgeClient`): the one place the
 * projector's objects become GitHub API calls, through the one adapter and
 * the one outbound door. It never sends a request of its own, never waits
 * and never retries: a refusal is the adapter's typed `ForgeError` (a budget
 * refusal carries when to resume), and the apply algorithm stops on it.
 *
 * How each class lives on GitHub:
 *
 *   - `milestone` — a milestone THE PROJECTOR CREATED (its creator is the
 *     publisher App's bot, read from the App registry) titled
 *     `<id> · <title>`, keyed by the id; two such milestones for one id are
 *     refused typed (`projection_store_duplicate_milestone`). A person's
 *     milestone is GitHub's own, whatever its title, and never written;
 *   - `issue` — an issue THE PROJECTOR OPENED (its author is the publisher
 *     App's bot), or one it ADOPTED (D's `adopt`: the issue a record's `gh`
 *     names, opened by anyone, trusted because the record at S says so).
 *     Its body is the text above (GitHub-owned, kept EXACTLY) and the
 *     projector's REGION: its marker (`itemMarker`) through its end marker,
 *     which always ends the body (`regionBody`). The region is found
 *     structurally (`generatedRegion`: the end marker that ends the body, the
 *     last marker of its key before it), never by parsing the text above, so a
 *     marker of any key or a fake end marker a reporter plants is their text.
 *     Only the region is the git-owned `block`. An adopted issue's text above
 *     is the reporter's: at the FIRST adoption (no receipt recorded it yet) the
 *     whole body is, markers and all, so a region forged at its end is never
 *     taken for the projector's; markers there are honoured only once the
 *     projector wrote them (this run, or a receipt's). Its digest is recorded
 *     at adoption, and an edit of it
 *     since (or text written past the projector's end) holds the region and is
 *     reported, never written over or truncated. Anyone can open an issue and
 *     copy a marker into it; an issue neither opened nor adopted by the
 *     projector is never read as its own. Its `parent` is the sub-issue link,
 *     its `blockedBy` the issue dependencies, its `pinned` the repository's
 *     pinned issues; another person's issue in a relation is spelled
 *     `#<number>`, which no key ever is, so it always differs from D.
 *     Its `labels` are names the projector never creates or claims: every
 *     label is declared in `docs/community/labels.json` and applied by
 *     `harness forge apply`. GitHub would create a missing label it is asked
 *     to put on an issue, so the store refuses that write typed
 *     (`projection_label_missing`) and sends each name as GitHub spells it
 *     (its names are case-insensitive). An adoption is refused typed when the
 *     number names no issue (`projection_store_adopt_missing`), a pull request
 *     (`projection_store_adopt_pull_request`), an issue two records name, or
 *     an item that also has the projector's own issue
 *     (`projection_store_adopt_conflict`). Locking an issue stops comments,
 *     not ownership: a locked issue is adopted like any other.
 *
 * The relations and the pin are read in one paginated GraphQL query; every
 * other read is a conditional REST list (an unchanged page costs no rate
 * limit). A relation longer than one page is refused typed, never truncated.
 */
import { isPlainObject } from "../../../shared/type-guards.ts";
import { deepFreeze } from "../../../kernel/integrity.ts";
import { readProjectMembership } from "../project-reads.ts";
import { HarnessError } from "../../../kernel/errors.ts";
import { compareUtf8Bytes } from "../../../kernel/ordered.ts";
import type { ForgeClient } from "../port.ts";
import { FORGE_APPS } from "../app-registry.ts";
import { isForgeError } from "../codes.ts";
import { repositoryPath } from "../repository-reads.ts";
import { FIELD_PHASES, PROJECTION_CLASSES, findItemMarker, generatedRegion, regionBody, type Fields, type Json, type ProjectionClass } from "./model.ts";
import type { Adoptions, LiveObject, ProjectionStore, ProjectionWrite } from "./store.ts";

export type GithubStoreOptions = Readonly<{
  /** `owner/name` of the repository the projection lives in. */
  repository: string;
  /** The most pages any one list read takes (`forge.request.maxPages`); a longer list is the adapter's typed refusal. */
  maxPages: number;
  /** An explicitly bound existing Project. Absence leaves legacy issue/milestone projection unchanged. */
  project?: ProjectMembershipTarget & Readonly<{
    /** Sanitized observations at the actual boundary; the normal host records these through its immutable operation journal. */
    observe?: (observation: ProjectMembershipObservation) => void | Promise<void>;
    /** Only actual prior intent's parsed native returns, authenticated and Project/source-bound by the normal host. */
    restoreExpectedReturnedItems?: readonly Readonly<{ issueKey: string; itemId: string }>[];
  }>;
}>;

export type ProjectMembershipTarget = Readonly<{
  id: string; title: string; organizationId: string; repositoryId: number; repositoryNodeId: string;
}>;
type MembershipFace = Readonly<{ key: string; number: number; id: number; nodeId: string }>;
export type ProjectMembershipRepository = Readonly<{ id: number; nodeId: string; fullName: string; organizationId: string }>;
/** Native identity evidence only: no issue titles/bodies, custom field values or manual progress. */
export type ProjectMembershipObservation =
  | Readonly<{
      phase: "membership-read"; purpose: "read" | "prewrite" | "read-after-known-write";
      requestedProjectId: string; project: Readonly<{ id: string; organizationId: string; public: boolean }> | null;
      repository: ProjectMembershipRepository; sourceFaces: readonly MembershipFace[];
      items: readonly Readonly<{ itemId: string; issueKey: string | null; contentKind: string; contentId: string | null; repositoryNodeId: string | null; archived: boolean }>[];
      exhausted: boolean; semanticComplete: boolean; failureCode: string | null;
    }>
  | Readonly<{
      phase: "membership-write-requested"; projectId: string; issueKey: string; requestedIssueNodeId: string;
      sourceFace: MembershipFace; repository: ProjectMembershipRepository;
    }>
  | Readonly<{
      phase: "membership-write-returned"; projectId: string; issueKey: string; requestedIssueNodeId: string; returnedItemId: string;
    }>
  | Readonly<{
      phase: "membership-reused"; projectId: string; issueKey: string; requestedIssueNodeId: string; observedItemId: string;
    }>
  | Readonly<{
      phase: "membership-write-refused"; projectId: string; issueKey: string; requestedIssueNodeId: string; forgeCode: string | null;
    }>;


/** An exact retained record has enumerable own data fields; cloning must never erase a required identity. */
function membershipRecord(candidate: unknown, keys: readonly string[]): candidate is Record<string, unknown> {
  return isPlainObject(candidate) && Reflect.ownKeys(candidate).length === keys.length
    && keys.every((key) => { const descriptor = Object.getOwnPropertyDescriptor(candidate, key); return descriptor?.enumerable === true && Object.hasOwn(descriptor, "value") && descriptor.value !== undefined; })
    && Reflect.ownKeys(candidate).every((key) => typeof key === "string" && keys.includes(key));
}
function membershipText(candidate: unknown): candidate is string {
  return typeof candidate === "string" && candidate.length > 0 && candidate.trim() === candidate && !/[\u0000-\u001f\u007f]/u.test(candidate);
}
function membershipArray(candidate: unknown, entry: (item: unknown) => boolean): boolean {
  return Array.isArray(candidate) && Object.getPrototypeOf(candidate) === Array.prototype && Reflect.ownKeys(candidate).length === candidate.length + 1
    && [...candidate.keys()].every((index) => { const descriptor = Object.getOwnPropertyDescriptor(candidate, String(index)); return descriptor?.enumerable === true && Object.hasOwn(descriptor, "value"); }) && candidate.every(entry);
}

/** The ONE retention schema for membership evidence: exact identity fields, never an arbitrary upstream body. */
export function parseProjectMembershipObservation(value: unknown): ProjectMembershipObservation {
  const invalid = (): never => refuse("projection_store_observation_invalid", "membership evidence is not an exact sanitized phase observation");
  const object = membershipRecord, text = membershipText, array = membershipArray;
  const positive = (candidate: unknown) => typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate > 0;
  const nullableText = (candidate: unknown) => candidate === null || text(candidate);
  const face = (candidate: unknown): boolean => object(candidate, ["key", "number", "id", "nodeId"])
    && text(candidate.key) && positive(candidate.number) && positive(candidate.id) && text(candidate.nodeId);
  const repository = (candidate: unknown): boolean => object(candidate, ["id", "nodeId", "fullName", "organizationId"])
    && positive(candidate.id) && text(candidate.nodeId) && text(candidate.fullName) && text(candidate.organizationId);
  const project = (candidate: unknown): boolean => candidate === null || (object(candidate, ["id", "organizationId", "public"])
    && text(candidate.id) && text(candidate.organizationId) && typeof candidate.public === "boolean");
  const item = (candidate: unknown): boolean => object(candidate, ["itemId", "issueKey", "contentKind", "contentId", "repositoryNodeId", "archived"])
    && text(candidate.itemId) && nullableText(candidate.issueKey) && typeof candidate.contentKind === "string" && ["issue", "pull-request", "draft", "redacted", "unknown"].includes(candidate.contentKind)
    && nullableText(candidate.contentId) && nullableText(candidate.repositoryNodeId) && typeof candidate.archived === "boolean";
  if (!isPlainObject(value) || Reflect.ownKeys(value).some((key) => !Object.hasOwn(Object.getOwnPropertyDescriptor(value, key) ?? {}, "value"))) return invalid();
  if (value.phase === "membership-read") {
    if (!object(value, ["phase", "purpose", "requestedProjectId", "project", "repository", "sourceFaces", "items", "exhausted", "semanticComplete", "failureCode"])
      || (typeof value.purpose !== "string" || !["read", "prewrite", "read-after-known-write"].includes(value.purpose)) || !text(value.requestedProjectId) || !project(value.project)
      || !repository(value.repository) || !array(value.sourceFaces, face) || !array(value.items, item)
      || typeof value.exhausted !== "boolean" || typeof value.semanticComplete !== "boolean" || !nullableText(value.failureCode)) return invalid();
  } else {
    const common = ["phase", "projectId", "issueKey", "requestedIssueNodeId"];
    const extra = value.phase === "membership-write-requested" ? ["sourceFace", "repository"]
      : value.phase === "membership-write-returned" ? ["returnedItemId"]
      : value.phase === "membership-reused" ? ["observedItemId"] : value.phase === "membership-write-refused" ? ["forgeCode"] : null;
    if (extra === null || !object(value, [...common, ...extra]) || !text(value.projectId) || !text(value.issueKey) || !text(value.requestedIssueNodeId)) return invalid();
    if ((value.phase === "membership-write-requested" && (!face(value.sourceFace) || !repository(value.repository)))
      || (value.phase === "membership-write-returned" && !text(value.returnedItemId))
      || (value.phase === "membership-reused" && !text(value.observedItemId))
      || (value.phase === "membership-write-refused" && !nullableText(value.forgeCode))) return invalid();
  }
  return deepFreeze(structuredClone(value)) as ProjectMembershipObservation;
}


/** GitHub's largest page. */
const PAGE_SIZE = 100;
/** An owned milestone's title: `<id> · <title>`. */
const MILESTONE_TITLE = /^([A-Z][A-Z0-9-]*) · /u;
/** The login GitHub gives the publisher App's installation: the one author whose issues and milestones are the projector's. */
const PROJECTOR_LOGIN = `${FORGE_APPS.publisher.name}[bot]`;

/** The relations and the pin of every issue, a page at a time. */
const RELATIONS_QUERY = `query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    issues(first: ${String(PAGE_SIZE)}, after: $cursor, states: [OPEN, CLOSED]) {
      pageInfo { hasNextPage endCursor }
      nodes { number isPinned parent { number } blockedBy(first: ${String(PAGE_SIZE)}) { totalCount nodes { number } } }
    }
  }
}`;

type RestLabel = Readonly<{ name: string }>;
type RestUser = Readonly<{ login: string }> | null | undefined;
type RestMilestone = Readonly<{ number: number; title: string; description: string | null; state: string; creator?: RestUser }>;
type RestIssue = Readonly<{
  id: number; node_id: string; number: number; title: string; body: string | null; state: string; state_reason: string | null;
  labels: readonly (Readonly<{ name: string }> | string)[]; milestone: Readonly<{ number: number }> | null; type?: Readonly<{ name: string }> | null;
  pull_request?: unknown; user?: RestUser;
}>;
type RelationNode = Readonly<{ number: number; isPinned: boolean; parent: Readonly<{ number: number }> | null; blockedBy: Readonly<{ totalCount: number; nodes: readonly Readonly<{ number: number }>[] }> }>;
type RelationsPage = Readonly<{ repository: Readonly<{ issues: Readonly<{ pageInfo: Readonly<{ hasNextPage: boolean; endCursor: string | null }>; nodes: readonly RelationNode[] }> }> | null }>;

/** What the store knows of one projected issue between its reads and writes. */
type IssueFacts = { number: number; id: number; nodeId: string; body: string; above: string; parent: number | null; blockedBy: number[] };

function refuse(code: string, message: string, details: Readonly<Record<string, string | number | boolean>> = {}): never {
  throw new HarnessError(`${code}: ${message}`, code, false, details);
}

/** Read the repository's native identity ONCE for plan discovery and effect revalidation, through the existing client. */
export async function readProjectMembershipRepository(client: ForgeClient, repository: string): Promise<ProjectMembershipRepository> {
  const answer = (await client.rest<unknown>({ method: "GET", path: repositoryPath(repository) })).data;
  if (!isPlainObject(answer) || !isPlainObject(answer.owner) || !Number.isSafeInteger(answer.id) || (answer.id as number) < 1
    || typeof answer.node_id !== "string" || answer.node_id.length === 0 || answer.full_name !== repository
    || typeof answer.owner.node_id !== "string" || answer.owner.node_id.length === 0) {
    refuse("projection_store_subject_invalid", "the repository read has no complete matching native identity");
  }
  return Object.freeze({ id: answer.id as number, nodeId: answer.node_id, fullName: repository, organizationId: answer.owner.node_id });
}

/** The ProjectionStore on `client` for `options.repository`. */
export function githubProjectionStore(client: ForgeClient, options: GithubStoreOptions): ProjectionStore {
  const base = repositoryPath(options.repository);
  const [owner, name] = options.repository.split("/") as [string, string];
  const issues = new Map<string, IssueFacts>();
  const keyOfNumber = new Map<number, string>();
  const milestones = new Map<string, number>();
  const keyOfMilestone = new Map<number, string>();
  /** The adopted issues whose region this store wrote in this run: their markers are the projector's own. */
  const regionWritten = new Set<string>();
  /** Each label's name as GitHub holds it, by its case-insensitive key. */
  const labelNames = new Map<string, string>();
  const project = options.project === undefined ? undefined : Object.freeze({ ...options.project });
  if (project !== undefined && (![project.id, project.title, project.organizationId, project.repositoryNodeId].every((value) => typeof value === "string" && value.length > 0) || !Number.isSafeInteger(project.repositoryId) || project.repositoryId < 1)) {
    refuse("projection_store_project_invalid", "a Project requires explicit native Project, organization and repository identities");
  }
  let memberAdoptions: Adoptions | null = null, membershipRead = false, readIssueObjects = false;
  const memberIds = new Map<string, string>();
  /** A successful mutation returned this native identity; the shared apply readback must verify it, not just logical fields. */
  const returnedMemberIds = new Map<string, string>();
  const restored = project?.restoreExpectedReturnedItems;
  if (restored !== undefined) {
    if (!membershipArray(restored, (entry) => membershipRecord(entry, ["issueKey", "itemId"]) && membershipText(entry.issueKey) && membershipText(entry.itemId))) {
      refuse("projection_store_membership_restore_invalid", "restored native returns require exact sanitized issue keys and item identities");
    }
    const itemIds = new Set<string>();
    for (const entry of restored) {
      if (returnedMemberIds.has(entry.issueKey) || itemIds.has(entry.itemId)) refuse("projection_store_membership_restore_invalid", "restored native returns must be unique by source key and item identity");
      returnedMemberIds.set(entry.issueKey, entry.itemId); itemIds.add(entry.itemId);
    }
  }


  const list = <T>(path: string, query: Readonly<Record<string, string>> = {}): Promise<readonly T[]> =>
    client.paginate<T>({ path: `${base}/${path}`, query }, { maxPages: options.maxPages, perPage: PAGE_SIZE });
  const spell = (number: number): string => keyOfNumber.get(number) ?? `#${String(number)}`;

  async function readMilestones(): Promise<LiveObject[]> {
    milestones.clear();
    keyOfMilestone.clear();
    return (await list<RestMilestone>("milestones", { state: "all" })).map((milestone): LiveObject => {
      const titled = MILESTONE_TITLE.exec(milestone.title);
      const fields = { title: milestone.title, description: milestone.description ?? "", state: milestone.state };
      // A person's milestone is GitHub's own whatever its title: it keys apart from every id and is never written.
      if (titled === null || milestone.creator?.login !== PROJECTOR_LOGIN) return { class: "milestone", key: `%${String(milestone.number)}`, owned: false, fields };
      const key = titled[1]!;
      if (milestones.has(key)) refuse("projection_store_duplicate_milestone", `milestones %${String(milestones.get(key))} and %${String(milestone.number)} are both the projector's ${key}`);
      milestones.set(key, milestone.number);
      keyOfMilestone.set(milestone.number, key);
      return { class: "milestone", key, owned: true, fields };
    });
  }

  async function relations(): Promise<Map<number, RelationNode>> {
    const byNumber = new Map<number, RelationNode>();
    let cursor: string | null = null;
    for (let page = 0; ; page += 1) {
      if (page >= options.maxPages) refuse("projection_store_too_many_issues", `${options.repository} has more than ${String(options.maxPages * PAGE_SIZE)} issues (forge.request.maxPages)`);
      const answer: RelationsPage = await client.graphql<RelationsPage>(RELATIONS_QUERY, { owner, name, cursor });
      if (answer.repository === null) refuse("projection_store_repository_missing", `GraphQL answers no repository ${options.repository}`);
      for (const node of answer.repository.issues.nodes) {
        if (node.blockedBy.totalCount > node.blockedBy.nodes.length) refuse("projection_store_relation_truncated", `#${String(node.number)} is blocked by ${String(node.blockedBy.totalCount)} issues, more than one page`);
        byNumber.set(node.number, node);
      }
      if (!answer.repository.issues.pageInfo.hasNextPage) return byNumber;
      cursor = answer.repository.issues.pageInfo.endCursor;
    }
  }

  async function readIssues(adoptions: Adoptions, includeIssueObjects = true): Promise<LiveObject[]> {
    issues.clear();
    keyOfNumber.clear();
    const all = await list<RestIssue>("issues", { state: "all" });
    const adoptedNumbers = new Set([...adoptions.values()].map((adoption) => adoption.number));
    const marked = all.flatMap((issue) => {
      // A pull request is no issue; an issue the projector did not open is never its own, marker or not (an adopted one is read below, by its number).
      if (issue.pull_request !== undefined || issue.user?.login !== PROJECTOR_LOGIN || adoptedNumbers.has(issue.number)) return [];
      const body = issue.body ?? "";
      // The projector's own region, found structurally; a body without one (edited after its end) keeps all its text above.
      const region = generatedRegion(body);
      if (region !== null) return [{ issue, key: region.key, block: region.block, above: region.above, adopted: false }];
      const marker = findItemMarker(body);
      return marker === null ? [] : [{ issue, key: marker.key, block: "", above: body, adopted: false }];
    });
    const byNumber = new Map(all.map((issue) => [issue.number, issue]));
    for (const [key, { number, established }] of [...adoptions].sort(([left], [right]) => compareUtf8Bytes(left, right))) {
      const issue = byNumber.get(number);
      if (issue === undefined) refuse("projection_store_adopt_missing", `${key}'s record names #${String(number)}, which is no issue of ${options.repository}`);
      if (issue.pull_request !== undefined) refuse("projection_store_adopt_pull_request", `${key}'s record names #${String(number)}, which is a pull request, not an issue`);
      const own = marked.find((entry) => entry.key === key);
      if (own !== undefined) refuse("projection_store_adopt_conflict", `${key} has the projector's own issue #${String(own.issue.number)} and its record names #${String(number)}: one record, one face`);
      const holder = [...adoptions].find(([other, value]) => value.number === number && other !== key);
      if (holder !== undefined) refuse("projection_store_adopt_conflict", `#${String(number)} is named by the records of both ${key} and ${holder[0]}`);
      // The reporter's text is never parsed for markers: only the projector's own region (ending the body, of this key) is
      // its block; before the first one, and after any text written past the projector's end, the whole body is the reporter's.
      const body = issue.body ?? "";
      // Honoured only once the projector itself wrote the region: established by a receipt, or written by this store in this run.
      const region = established || regionWritten.has(key) ? generatedRegion(body) : null;
      marked.push(region !== null && region.key === key ? { issue, key, block: region.block, above: region.above, adopted: true } : { issue, key, block: "", above: body, adopted: true });
    }
    for (const { issue, key, above } of marked) {
      if (keyOfNumber.has(issue.number)) continue;
      if (issues.has(key)) refuse("projection_store_duplicate_marker", `#${String(issues.get(key)!.number)} and #${String(issue.number)} both carry ${key}'s marker`);
      keyOfNumber.set(issue.number, key);
      issues.set(key, { number: issue.number, id: issue.id, nodeId: issue.node_id, body: issue.body ?? "", above, parent: null, blockedBy: [] });
    }
    // Membership needs the complete REST adoption/marker census and native faces, not issue relationships or field objects.
    if (!includeIssueObjects) return [];
    const related = await relations();
    return marked.map(({ issue, key, block, above, adopted }) => {
      const relation = related.get(issue.number);
      const facts = issues.get(key)!;
      facts.parent = relation?.parent?.number ?? null;
      facts.blockedBy = (relation?.blockedBy.nodes ?? []).map((node) => node.number);
      const closed = issue.state === "closed";
      const fields: Fields = {
        title: issue.title,
        block,
        type: issue.type?.name ?? null,
        labels: issue.labels.map((label) => (typeof label === "string" ? label : label.name).toLowerCase()).sort(compareUtf8Bytes),
        milestone: issue.milestone === null ? null : keyOfMilestone.get(issue.milestone.number) ?? `%${String(issue.milestone.number)}`,
        parent: facts.parent === null ? null : spell(facts.parent),
        blockedBy: facts.blockedBy.map(spell).sort(compareUtf8Bytes),
        state: issue.state,
        stateReason: closed ? issue.state_reason : null,
        pinned: relation?.isPinned ?? false,
      };
      // An adopted issue's text above is the reporter's: the apply algorithm keeps its digest and never writes over an edit of it.
      return adopted ? { class: "issue", key, owned: true, fields, above } : { class: "issue", key, owned: true, fields };
    });
  }

  function issueFacts(key: string): IssueFacts {
    return issues.get(key) ?? refuse("projection_store_unknown", `no issue carries ${key}'s marker (read the store first)`);
  }
  function milestoneNumber(value: Json): number | null {
    if (value === null) return null;
    return milestones.get(String(value)) ?? refuse("projection_store_unknown", `no milestone ${String(value)} (it is written before the issues that carry it)`);
  }

  /** Each label as GitHub spells it; one that does not exist is refused, never created by the issue write (labels.json and `forge apply` own them). */
  function existingLabels(value: Json, key: string): readonly string[] {
    const wanted = (value as readonly Json[]).map(String);
    const missing = wanted.filter((name) => !labelNames.has(name.toLowerCase()));
    if (missing.length > 0) refuse("projection_label_missing", `issue/${key} carries ${missing.join(", ")}, which ${options.repository} does not have: declare it in docs/community/labels.json and run harness forge apply (the projector creates no label)`);
    return wanted.map((name) => labelNames.get(name.toLowerCase())!);
  }

  async function writeMilestone(write: ProjectionWrite): Promise<void> {
    if (write.kind === "create") {
      const created = await client.rest<RestMilestone>({ method: "POST", path: `${base}/milestones`, body: { ...write.fields } });
      milestones.set(write.key, created.data.number);
      keyOfMilestone.set(created.data.number, write.key);
      return;
    }
    const number = milestones.get(write.key) ?? refuse("projection_store_unknown", `no milestone ${write.key}`);
    await client.rest({ method: "PATCH", path: `${base}/milestones/${String(number)}`, body: { ...write.fields } });
  }

  /** The REST body of an issue's own fields (`title`, `block`, `type`, `labels`, `milestone`, `state`, `stateReason`). */
  function issueBody(key: string, fields: Fields, above: string): Record<string, unknown> {
    const body: Record<string, unknown> = {};
    if ("title" in fields) body.title = fields.title;
    if ("block" in fields) {
      // The text above the projector's region is GitHub-owned and kept EXACTLY (as read); only the region is rewritten.
      body.body = regionBody(above, String(fields.block), key);
    }
    if ("type" in fields) body.type = fields.type;
    if ("labels" in fields) body.labels = existingLabels(fields.labels!, key);
    if ("milestone" in fields) body.milestone = milestoneNumber(fields.milestone);
    if ("state" in fields) body.state = fields.state;
    if ("stateReason" in fields) body.state_reason = fields.stateReason;
    return body;
  }

  async function writeIssue(write: ProjectionWrite): Promise<void> {
    if (write.kind === "notice") {
      await client.rest({ method: "POST", path: `${base}/issues/${String(issueFacts(write.key).number)}/comments`, body: { body: String(write.fields.text) } });
      return;
    }
    if (write.kind === "create") {
      const created = await client.rest<RestIssue>({ method: "POST", path: `${base}/issues`, body: issueBody(write.key, write.fields, "") });
      issues.set(write.key, { number: created.data.number, id: created.data.id, nodeId: created.data.node_id, body: created.data.body ?? "", above: "", parent: null, blockedBy: [] });
      keyOfNumber.set(created.data.number, write.key);
      return;
    }
    const facts = issueFacts(write.key);
    const own = issueBody(write.key, write.fields, facts.above);
    if ("block" in write.fields) regionWritten.add(write.key);
    if (Object.keys(own).length > 0) {
      const updated = await client.rest<RestIssue>({ method: "PATCH", path: `${base}/issues/${String(facts.number)}`, body: own });
      facts.body = updated.data.body ?? facts.body;
    }
    if ("parent" in write.fields) {
      const parent = write.fields.parent;
      if (parent === null) {
        if (facts.parent !== null) await client.rest({ method: "DELETE", path: `${base}/issues/${String(facts.parent)}/sub_issue`, body: { sub_issue_id: facts.id } });
        facts.parent = null;
      } else {
        const target = issueFacts(String(parent));
        // Already its parent: nothing to send.
        if (facts.parent !== target.number) await client.rest({ method: "POST", path: `${base}/issues/${String(target.number)}/sub_issues`, body: { sub_issue_id: facts.id, replace_parent: true } });
        facts.parent = target.number;
      }
    }
    if ("blockedBy" in write.fields) {
      const wanted = (write.fields.blockedBy as readonly Json[]).map((key) => issueFacts(String(key)));
      for (const blocker of wanted) {
        if (facts.blockedBy.includes(blocker.number)) continue;
        await client.rest({ method: "POST", path: `${base}/issues/${String(facts.number)}/dependencies/blocked_by`, body: { issue_id: blocker.id } });
      }
      const wantedNumbers = new Set(wanted.map((blocker) => blocker.number));
      for (const number of facts.blockedBy) {
        if (wantedNumbers.has(number)) continue;
        const id = [...issues.values()].find((other) => other.number === number)?.id
          ?? refuse("projection_store_unknown", `#${String(facts.number)} is blocked by #${String(number)}, which is not the projector's: it is a foreign change`);
        await client.rest({ method: "DELETE", path: `${base}/issues/${String(facts.number)}/dependencies/blocked_by/${String(id)}` });
      }
      facts.blockedBy = wanted.map((blocker) => blocker.number);
    }
    if ("pinned" in write.fields) {
      const mutation = write.fields.pinned === true ? "pinIssue" : "unpinIssue";
      await client.graphql(`mutation($issueId: ID!) { ${mutation}(input: { issueId: $issueId }) { issue { number } } }`, { issueId: facts.nodeId });
    }
  }

  function boundProject(): NonNullable<GithubStoreOptions["project"]> {
    return project ?? refuse("projection_store_project_unbound", "membership was requested without an explicit existing Project binding");
  }

  async function observeMembership(observation: ProjectMembershipObservation): Promise<void> {
    const parsed = parseProjectMembershipObservation(observation);
    try { await boundProject().observe?.(parsed); }
    catch {
      const knownItemId = parsed.phase === "membership-write-returned" ? parsed.returnedItemId
        : parsed.phase === "membership-reused" ? parsed.observedItemId : undefined;
      const nativeRefusal = parsed.phase === "membership-write-refused" ? parsed.forgeCode : null;
      return refuse("projection_store_observation_failed", "the normal host could not retain Project membership evidence", {
        phase: parsed.phase, projectId: project!.id,
        ...(knownItemId === undefined ? {} : { knownItemId }),
        ...(nativeRefusal === null ? {} : { nativeRefusal }),
      });
    }
  }

  async function membershipRepository(): Promise<ProjectMembershipRepository> {
    const target = boundProject(), repository = await readProjectMembershipRepository(client, options.repository);
    if (repository.id !== target.repositoryId || repository.nodeId !== target.repositoryNodeId || repository.organizationId !== target.organizationId) {
      refuse("projection_store_subject_changed", "the current repository does not match the bound native Project membership subject");
    }
    return repository;
  }

  function membershipFaces(adoptions: Adoptions): readonly MembershipFace[] {
    const nativeIds = new Set<string>();
    return [...adoptions].sort(([left], [right]) => compareUtf8Bytes(left, right)).map(([key, adoption]) => {
      const facts = issueFacts(key);
      if (!Number.isSafeInteger(facts.number) || facts.number !== adoption.number || !Number.isSafeInteger(facts.id) || facts.id < 1 || typeof facts.nodeId !== "string" || facts.nodeId.length === 0 || nativeIds.has(facts.nodeId)) {
        refuse("projection_store_adopt_conflict", "membership source faces have no unique native issue identity");
      }
      nativeIds.add(facts.nodeId);
      return { key, number: facts.number, id: facts.id, nodeId: facts.nodeId };
    });
  }

  /** Read identity once through the existing all-archive Project owner; unknown is never absence. */
  async function readMembers(adoptions: Adoptions, purpose: Extract<ProjectMembershipObservation, { phase: "membership-read" }>["purpose"]): Promise<LiveObject[]> {
    const target = boundProject(), repository = await membershipRepository(), faces = membershipFaces(adoptions);
    const byNode = new Map(faces.map((face) => [face.nodeId, face]));
    const membership = await readProjectMembership({ client, organization: owner, maxPages: options.maxPages }, target.id, target.title);
    const classified = membership.items.nodes.map((item) => {
      const content = item.content, candidate = "id" in content ? byNode.get(content.id) : undefined;
      const matches = candidate !== undefined && content.kind === "issue" && content.number === candidate.number && content.repository.id === repository.nodeId && content.repository.nameWithOwner === repository.fullName;
      return { item, candidate, key: matches ? candidate.key : null };
    });
    await observeMembership({
      phase: "membership-read", purpose, requestedProjectId: target.id,
      project: membership.project === null ? null : { id: membership.project.id, organizationId: membership.project.owner.id, public: membership.project.public },
      repository, sourceFaces: faces, items: classified.map(({ item, key }) => ({ itemId: item.id, issueKey: key, contentKind: item.content.kind,
        contentId: "id" in item.content ? item.content.id : null, repositoryNodeId: "repository" in item.content ? item.content.repository.id : null, archived: item.isArchived })),
      exhausted: membership.items.exhausted, semanticComplete: membership.semanticComplete, failureCode: membership.items.failureCode,
    });
    if (membership.failure !== null) throw membership.failure;
    if (!membership.items.exhausted || !membership.semanticComplete) refuse("projection_store_membership_unknown", "Project membership is partial or holds unreadable content; absence is unknown");
    if (membership.project?.id !== target.id || membership.project.owner.id !== target.organizationId) refuse("projection_store_subject_changed", "the native Project owner differs from the bound membership subject");
    memberIds.clear();
    const result = classified.map(({ item, candidate, key }): LiveObject => {
      if (candidate !== undefined && key === null) refuse("projection_store_subject_changed", "a source issue's Project content changed kind, repository or number");
      if (key === null) return { class: "project-item", key: `#${item.id}`, owned: false, fields: { projectId: target.id, issueKey: `#${item.id}` } };
      if (memberIds.has(key)) refuse("projection_store_membership_duplicate", `more than one Project item names the source face ${key}`);
      memberIds.set(key, item.id);
      const returned = returnedMemberIds.get(key);
      if (returned !== undefined && item.id !== returned) refuse("projection_store_membership_readback_changed", "the returned Project item identity did not read back", { knownItemId: returned, observedItemId: item.id, projectId: target.id, issueKey: key });
      return { class: "project-item", key, owned: true, fields: { projectId: target.id, issueKey: key } };
    });
    for (const [key, returned] of returnedMemberIds) if (memberIds.get(key) === returned) returnedMemberIds.delete(key);
    membershipRead = true;
    return result;
  }

  async function writeMember(write: ProjectionWrite): Promise<void> {
    const target = boundProject();
    if (write.phase !== "create" || write.kind !== "create" || write.fields.projectId !== target.id || write.fields.issueKey !== write.key || Object.keys(write.fields).length !== 2) {
      refuse("projection_store_membership_write_invalid", "membership only ensures a bound source issue in an existing Project; it never moves, edits or deletes an item");
    }
    if (!membershipRead || memberAdoptions === null || !memberAdoptions.has(write.key)) refuse("projection_store_unknown", "read the bound source membership before ensuring it");
    const before = membershipFaces(memberAdoptions).find((face) => face.key === write.key)!;
    await readIssues(memberAdoptions, readIssueObjects);
    const current = membershipFaces(memberAdoptions).find((face) => face.key === write.key)!;
    if (before.id !== current.id || before.nodeId !== current.nodeId || before.number !== current.number) refuse("projection_store_subject_changed", "the source issue changed native identity before the membership write");
    await readMembers(memberAdoptions, "prewrite");
    const existing = memberIds.get(write.key);
    if (existing !== undefined) {
      await observeMembership({ phase: "membership-reused", projectId: target.id, issueKey: write.key, requestedIssueNodeId: current.nodeId, observedItemId: existing });
      return;
    }
    const knownItemId = returnedMemberIds.get(write.key);
    if (knownItemId !== undefined) refuse("projection_store_membership_return_unobserved", "a prior native returned item is still absent; a new add cannot replace that unresolved identity", { knownItemId, projectId: target.id, issueKey: write.key });
    await observeMembership({ phase: "membership-write-requested", projectId: target.id, issueKey: write.key, requestedIssueNodeId: current.nodeId, sourceFace: current, repository: await membershipRepository() });
    let answer: unknown;
    try {
      answer = await client.graphql<unknown>(`mutation ProjectMembershipAdd($projectId: ID!, $contentId: ID!) { addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) { item { id } } }`, { projectId: target.id, contentId: current.nodeId });
    } catch (error) {
      await observeMembership({ phase: "membership-write-refused", projectId: target.id, issueKey: write.key, requestedIssueNodeId: current.nodeId, forgeCode: isForgeError(error) ? error.forgeCode : null });
      throw error;
    }
    if (!isPlainObject(answer) || !isPlainObject(answer.addProjectV2ItemById) || !isPlainObject(answer.addProjectV2ItemById.item) || typeof answer.addProjectV2ItemById.item.id !== "string" || answer.addProjectV2ItemById.item.id.length === 0) {
      refuse("projection_store_membership_outcome_unknown", "the mutation may have linked the source issue but returned no native item identity", { projectId: target.id, issueKey: write.key, requestedIssueNodeId: current.nodeId });
    }
    // Parse before caching or exposing a native ID; malformed provider data never reappears in error details.
    const returned = parseProjectMembershipObservation({ phase: "membership-write-returned", projectId: target.id, issueKey: write.key, requestedIssueNodeId: current.nodeId, returnedItemId: answer.addProjectV2ItemById.item.id });
    if (returned.phase !== "membership-write-returned") refuse("projection_store_observation_invalid", "the returned membership phase changed");
    returnedMemberIds.set(write.key, returned.returnedItemId);
    await observeMembership(returned);
    // applyProjection owns the complete readback. Its next read verifies the returned identity as well as D's fields.
  }

  const writers: Readonly<Record<ProjectionClass, (write: ProjectionWrite) => Promise<void>>> = {
    milestone: writeMilestone, issue: writeIssue, "project-item": writeMember,
  };

  return Object.freeze({
    read: async (classes: readonly ProjectionClass[], adoptions: Adoptions) => {
      const objects: LiveObject[] = [];
      if (classes.some((name) => !PROJECTION_CLASSES.includes(name))) refuse("projection_store_class_unknown", "an unknown projection class was requested");
      if (classes.includes("project-item")) boundProject();
      if (returnedMemberIds.size > 0 && (!classes.includes("project-item") || [...returnedMemberIds.keys()].some((key) => !adoptions.has(key)))) {
        refuse("projection_store_membership_restore_invalid", "known native returns are not bound to the selected source faces");
      }
      memberAdoptions = new Map([...adoptions].map(([key, value]) => [key, { ...value }]));
      membershipRead = false;
      readIssueObjects = classes.includes("issue");
      // Labels and milestones are read whenever issues are: an issue's labels and milestone are spelled through them.
      if (classes.includes("issue")) {
        labelNames.clear();
        for (const label of await list<RestLabel>("labels")) labelNames.set(label.name.toLowerCase(), label.name);
      }
      if (classes.includes("milestone") || classes.includes("issue")) {
        const live = await readMilestones();
        if (classes.includes("milestone")) objects.push(...live);
      }
      if (classes.includes("issue") || classes.includes("project-item")) {
        const live = await readIssues(adoptions, readIssueObjects);
        if (classes.includes("issue")) objects.push(...live);
      }
      if (classes.includes("project-item")) objects.push(...await readMembers(adoptions, returnedMemberIds.size > 0 ? "read-after-known-write" : "read"));
      return objects;
    },
    write: async (write: ProjectionWrite) => {
      const phases = FIELD_PHASES[write.class], writer = writers[write.class];
      if (!PROJECTION_CLASSES.includes(write.class) || phases === undefined || writer === undefined) refuse("projection_store_class_unknown", "an unknown projection class was requested");
      const unknown = Object.keys(write.fields).filter((field) => write.kind !== "notice" && phases[field] === undefined);
      if (unknown.length > 0) refuse("projection_store_field_unknown", `${write.class}/${write.key}: ${unknown.join(", ")} is not a git-owned field`);
      if (write.kind === "notice" && write.class !== "issue") refuse("projection_store_notice_unsupported", `a notice is an issue comment; ${write.class}/${write.key} has none`);
      return writer(write);
    },
  });
}
