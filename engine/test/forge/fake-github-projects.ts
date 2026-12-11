/**
 * The existing Project protocol fixture extracted from plan.test.ts@c2b677db.
 * Shared by schema/read and content-projection tests on the ONE fake GitHub.
 * No second HTTP client or issue registry: content resolves through the caller's existing fake issue owner.
 */
import type { FakeGithub } from "./fake-github.ts";

type ProjectOptionFixture = { id?: string; name: string; color: string; description: string };
type ProjectFieldFixture = { id: string; name: string; dataType: string; options?: ProjectOptionFixture[] };
type ProjectItemFixture = { id: string; values: Record<string, string | null>; note: string; isArchived?: boolean; type?: string; content?: Record<string, unknown> | null; fieldValues?: (Record<string, unknown> | null)[] };
type ProjectStateFixture = { id: string; title: string; public: boolean; created: boolean; fields: ProjectFieldFixture[]; items: ProjectItemFixture[]; views: { id: string; name: string }[] };
type ProjectReadFixture = {
  kind: "discovery" | "fields" | "items" | "values"; first: number; after: string | null; projectId?: string; itemId?: string;
  query: string; variables: Record<string, unknown>; connection: Record<string, unknown>; data: Record<string, unknown>;
};

/** One Project protocol fixture: real connection slices and native-node lookup; omitting an old option ID clears its stored item values. */
export function projectGithub(fake: FakeGithub, initial: "missing" | "populated" | "empty" = "missing") {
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
    contentById?: (id: string) => Record<string, unknown> | undefined;
    beforeAdd?: (project: ProjectStateFixture, contentId: string) => void;
    dropMembershipAdd?: boolean; addResponseItemId?: string; refuseMembershipAdd?: boolean;
  } = { ignoreExistingOptionIds: false, changeIdentityAfterFirstRead: false, omitItemCount: false, hideCreatedProject: false, discoveryPageSize: 100, fieldsPageSize: 100, itemsPageSize: 100, valuesPageSize: 100 };
  let nextOption = 0, discoveryReads = 0, nodeReads = 0, nextMembership = 0;
  const itemScopes: { archivedStates: string[]; query: string }[] = [];
  const reads: ProjectReadFixture[] = [];
  const writes: { query: string; variables: Record<string, unknown> }[] = [];
  fake.route("POST", /^\/graphql$/u, (request) => {
    const { query, variables } = request.body as { query: string; variables: Record<string, unknown> };
    // Compose with the SAME fake GitHub's issue routes; this fixture owns only Project operations.
    if (!/\b(?:projectsV2|ProjectV2|ProjectV2Item|createProjectV2|updateProjectV2|createProjectV2Field|updateProjectV2Field|addProjectV2ItemById)\b/u.test(query)) return undefined;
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
    if (query.includes("addProjectV2ItemById(")) {
      const target = projects.find((candidate) => candidate.created && candidate.id === variables.projectId);
      const contentId = variables.contentId;
      if (target === undefined || typeof contentId !== "string") return invalid("Unknown Project membership target");
      if (controls.refuseMembershipAdd) return invalid("Synthetic Project membership refusal");
      controls.beforeAdd?.(target, contentId);
      const existing = target.items.find((item) => item.content?.id === contentId);
      if (existing !== undefined) return { status: 200, body: { data: { addProjectV2ItemById: { item: { id: controls.addResponseItemId ?? existing.id } } } } };
      const content = controls.contentById?.(contentId);
      if (content === undefined || (content.__typename !== "Issue" && content.__typename !== "PullRequest")) return invalid("Unknown existing issue or pull request");
      let id: string;
      do { id = `PVTI_added_${String(++nextMembership)}`; } while (target.items.some((item) => item.id === id));
      if (!controls.dropMembershipAdd) target.items.push({ id, type: content.__typename === "Issue" ? "ISSUE" : "PULL_REQUEST", isArchived: false, content: structuredClone(content), values: {}, fieldValues: [], note: "" });
      return { status: 200, body: { data: { addProjectV2ItemById: { item: { id: controls.addResponseItemId ?? id } } } } };
    }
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
