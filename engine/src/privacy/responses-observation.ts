/** Bounded public projection of UNTRUSTED native resources/events; never replay this output. */
import type { HeldSet } from "./held-set.ts";
import { InputError } from "../kernel/errors.ts";
import { deepFreeze } from "../kernel/integrity.ts";
import { snapshotJsonValue, type SnapshotJsonValue } from "../kernel/safe-structural.ts";
import { mapJsonValues, mapStringValues, type StringValueLocation } from "../shared/string-values.ts";
import { isPlainObject } from "../shared/type-guards.ts";
import { resolveResponsesTransportConfig, type ResponsesTransportConfigInput } from "../shared/llm/config.ts";
import { DEFAULT_PRIVACY_POLICY, redactionReplacement, type PrivacyPolicy } from "./privacy-policy.ts";
import { applyRedactions, redactMessagesTogether, type DetectionOptions } from "./redaction-engine.ts";
import { isSensitiveHeaderName, isSensitiveKeyName } from "./secret-signals.ts";
import { responseObservationSlot, responseObservationLocation, isResponseObservationResource } from "./responses-redaction.ts";
import { rememberableDeclaredValue } from "./secret-intelligence.ts";
import { isResponseUsageValue, parseResponseResource, projectResponse, type ResponseProjection, type ResponseStatus } from "../shared/llm/responses.ts";
import { RESPONSE_USAGE_SCHEMA, isUsageObservationSchema, isUsageObservationValue, type UsageObservationSchema } from "../shared/llm/usage-contracts.ts";

/** `limits` is REQUIRED: the configured `runtime.responses` transport, never a code fallback (a2-design M5). */
export type ResponseObservationOptions = Readonly<{ policy?: PrivacyPolicy; limits: ResponsesTransportConfigInput; heldCredentials?: HeldSet; detection?: Omit<DetectionOptions, "learningScope"> }>;
export type ResponseDisplay = Readonly<Omit<ResponseProjection, "response" | "toolCalls"> & { toolCalls: readonly Readonly<{ id: string; type: "function"; function: Readonly<{ name: string; arguments: string }> }>[] }>;
export type ResponseObservationEnvelope = Readonly<{ headers: Readonly<Record<string, string>>; response?: SnapshotJsonValue; display?: ResponseDisplay; diagnostic?: Readonly<{ message?: string; code?: string; type?: string }> }>;
export type ResponseEnvelopeOptions = ResponseObservationOptions & Readonly<{
  selectedHeaders?: readonly string[]; status?: ResponseStatus; kind?: "error";
  /** Host-declared usage objects relative to the response body, never paths supplied by its payload. */
  usageRoots?: readonly (readonly (string | number)[])[];
  /** Complete trusted source contract for those roots; absent keeps native Responses semantics. */
  usageSchema?: UsageObservationSchema;
}>;
type ResponseEnvelopeInput = Readonly<{ headers: Readonly<Record<string, string>>; response?: unknown; evidence?: readonly unknown[] }>;

export function observeResponseProtocol(value: unknown, options: ResponseObservationOptions): SnapshotJsonValue {
  return observe(value, options, false) as SnapshotJsonValue;
}
/** Trusted API wrapper; provider objects never select this normalization mode. */
export function observeResponseEnvelope(value: ResponseEnvelopeInput, options: ResponseEnvelopeOptions): ResponseObservationEnvelope {
  return observe(value, options, true) as ResponseObservationEnvelope;
}
/** Positions in the bounded response body only. A parent is a row index; the root has no parent or member ordinal. */
export type ResponseBodyOccurrence = Readonly<{
  parent: number | null;
  sourceOrdinal: number | null;
  projectedOrdinal: number | null;
  kind: "object" | "array" | "string" | "number" | "boolean" | "null";
}>;

/** Host-only correspondence for this observation. Whole-body suppression, subtree replacement or argument normalization leaves no witness. */
export function observeResponseEnvelopeWithWitness(value: ResponseEnvelopeInput, options: ResponseEnvelopeOptions): Readonly<{
  observation: ResponseObservationEnvelope;
  bodyWitness: readonly ResponseBodyOccurrence[] | null;
}> {
  const trace = new BodyProjectionTrace();
  const observation = observe(value, options, true, trace) as ResponseObservationEnvelope;
  return deepFreeze({ observation, bodyWitness: trace.finish(observation.response) });
}

function observe(value: unknown, options: ResponseEnvelopeOptions, envelope: boolean, trace?: BodyProjectionTrace): SnapshotJsonValue | ResponseObservationEnvelope {
  const limits = resolveResponsesTransportConfig(options.limits), policy = options.policy ?? DEFAULT_PRIVACY_POLICY;
  const structural = { maximumDepth: limits.maximumDepth, maximumNodes: limits.maximumNodes };
  let usageRoots: readonly (readonly (string | number)[])[] | undefined;
  let usageSchema: UsageObservationSchema = RESPONSE_USAGE_SCHEMA;
  if (envelope && options.usageSchema !== undefined) {
    if (!isUsageObservationSchema(options.usageSchema)) {
      throw new InputError("Response usage schema must be a trusted object contract", "responses_observation_usage_schema_invalid");
    }
    usageSchema = options.usageSchema;
  }
  if (envelope && options.usageRoots !== undefined) {
    const roots = snapshotJsonValue(options.usageRoots, structural, "responses_observation_usage_roots_invalid");
    if (!Array.isArray(roots) || roots.some(root => !Array.isArray(root) || root.some((key: unknown) =>
      typeof key !== "string" && !(typeof key === "number" && Number.isSafeInteger(key) && key >= 0)))) {
      throw new InputError("Response usage roots must be typed body-relative paths", "responses_observation_usage_roots_invalid");
    }
    usageRoots = roots as readonly (readonly (string | number)[])[];
  }
  // One structural snapshot budgets the two subtrees together. The trusted
  // wrapper contributes one derived node/depth level, excluded from provider limits.
  const input = value as Readonly<{ headers: unknown; response?: unknown; evidence?: readonly unknown[] }>;
  const snapshot = snapshotJsonValue(envelope ? { headers: input.headers, ...(Object.hasOwn(input, "response") ? { response: input.response } : {}), ...(input.evidence?.length ? { evidence: input.evidence } : {}) } : value,
    envelope ? { maximumDepth: structural.maximumDepth + 1, maximumNodes: structural.maximumNodes + 1 } : structural, "responses_observation_structure_invalid");
  const checkBytes = (part: unknown, maximum: number): void => {
    if (Buffer.byteLength(JSON.stringify(part), "utf8") > maximum) throw new InputError("Response observation exceeds its byte bound", "responses_observation_too_large");
  };
  if (envelope) {
    const parts = snapshot as Record<string, SnapshotJsonValue>;
    checkBytes(parts.headers, limits.maximumResponseHeaderBytes);
    const bodyBytes = Object.hasOwn(parts, "response") ? Buffer.byteLength(JSON.stringify(parts.response), "utf8") : 0;
    const evidenceBytes = Object.hasOwn(parts, "evidence") ? Buffer.byteLength(JSON.stringify(parts.evidence), "utf8") : 0;
    if (bodyBytes + evidenceBytes > limits.maximumResponseBytes) throw new InputError("Response observation exceeds its byte bound", "responses_observation_too_large");
  } else checkBytes(snapshot, limits.maximumResponseBytes);
  const marker = redactionReplacement("token", policy);
  const record = isPlainObject(snapshot) ? snapshot : undefined;
  const resource = envelope && isPlainObject(record?.response) ? record.response : undefined;
  const status = options.status ?? resource?.status;
  if (options.kind !== "error" && envelope && resource?.object === "response" && Array.isArray(resource.output) && !["completed", "failed", "incomplete", "cancelled"].includes(String(status))) return deepFreeze({ headers: {} });
  const native = options.kind !== "error" && envelope && resource?.object === "response" && Array.isArray(resource.output) ? projectResponse(parseResponseResource(resource), status as ResponseStatus) : undefined;
  const locationOf = (location: StringValueLocation): StringValueLocation => responseObservationLocation(location, envelope);
  const slot = (location: StringValueLocation) => envelope && (!["response", "evidence"].includes(String(location.path[0])) || options.kind === "error") ? "text" : responseObservationSlot(locationOf(location));
  // A header's value is judged by THE ONE header rule (an allowlist: a URL-valued header such as a signed
  // Location, Link or Referer is sensitive); every other key by the key-name rule.
  const header = (location: StringValueLocation) => envelope && location.path.length === 2 && location.path[0] === "headers";
  const headerTelemetry = (item: unknown, location: StringValueLocation) => header(location) && typeof item === "string" && isRateLimitHeaderValue(String(location.path[1]), item);
  const numeric = (item: unknown, location: StringValueLocation) => headerTelemetry(item, location) || options.kind !== "error" && isNativeUsage(item, locationOf(location))
    || usageRoots !== undefined && location.path[0] === "response" && usageRoots.some(root =>
      location.path.length > root.length + 1 && root.every((key, index) => key === location.path[index + 1])
      && isUsageObservationValue(usageSchema, location.path.slice(root.length + 1), item));
  const sensitive = (item: unknown, location: StringValueLocation) => typeof location.path.at(-1) === "string"
    && (header(location) ? isSensitiveHeaderName(String(location.path.at(-1))) : isSensitiveKeyName(String(location.path.at(-1)))) && !numeric(item, location);
  const eventType = record && typeof record.type === "string" ? record.type : undefined;
  const progress = !isResponseObservationResource(record) && eventType !== undefined && (Object.hasOwn(record!, "sequence_number") || eventType.startsWith("response.") || eventType === "error") &&
    !["response.completed", "response.failed", "response.incomplete", "response.cancelled"].includes(eventType);
  // Future terminal fields can declare strings from any earlier progress
  // payload (including keys/IDs). Only fixed numeric progress fields are public.
  if (progress) return deepFreeze(Object.fromEntries(
    ["sequence_number", "output_index", "content_index", "summary_index", "command_index"].flatMap(key => {
      const item = record![key];
      return typeof item === "number" && Number.isSafeInteger(item) && item >= 0 ? [[key, item]] : [];
    })));
  // Searched for in text: the held values at or above the held floor (the
  // held-set owner's `matched`); a shorter one is replaced only where a whole
  // string equals it (`exact`), never inside text.
  const exact: readonly string[] = options.heldCredentials?.values() ?? [];
  const localCredentials: string[] = [...(options.heldCredentials?.matched() ?? [])];
  const hidden = (location: StringValueLocation) => {
    const kind = slot(location);
    return kind === "opaque" || kind === "credential" || kind === "url";
  };
  // Mask whole semantic slots before detection, including malformed object values.
  const visible = mapJsonValues(snapshot, (item, location) => {
    if (slot(location) === "credential" || sensitive(item, location)) {
      mapStringValues(item, text => { if (rememberableDeclaredValue(text)) localCredentials.push(text); return text; });
    }
    if (!hidden(location)) return item;
    if (trace && location.path[0] === "response" && typeof item !== "string") trace.withhold();
    return marker;
  });
  const texts: string[] = native ? [native.content, native.refusal, native.reasoning, native.model, native.finishReason] : [], keys = new Set<string>(), argumentsByPath = new Map<string, unknown>(), argumentsByText = new Map<string, unknown>();
  mapStringValues(visible, (text, location) => {
    texts.push(text);
    if (location.path.at(-1) === "arguments") {
      try {
        const parsed = snapshotJsonValue(JSON.parse(text), structural, "responses_observation_structure_invalid");
        argumentsByPath.set(JSON.stringify(location.path), parsed); argumentsByText.set(text, parsed);
        mapStringValues(parsed, leaf => { texts.push(leaf); return leaf; }, key => { keys.add(key); });
      } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
    }
    return text;
  }, key => { keys.add(key); });
  const held = localCredentials;
  const turn = redactMessagesTogether([...texts, ...keys], policy, {
    ...(options.detection?.profile === undefined ? {} : { profile: options.detection.profile }),
    ...(options.detection?.settings === undefined ? {} : { settings: options.detection.settings }),
    declaredValues: [...held, ...(options.detection?.declaredValues ?? [])], ...(options.heldCredentials === undefined ? {} : { heldCredentials: options.heldCredentials }) });
  const safeText = (text: string) => held.includes(text) || exact.includes(text) ? marker : turn.redact(text);
  const safeIdentity = (text: string) => held.includes(text) || exact.includes(text) ? marker : applyRedactions(text, turn.detectProtocolIdentity(text), policy);
  // Redacted keys are observation aliases, never protocol/routing identities.
  // Allocate from the existing key set so collisions cannot erase evidence.
  const keyProjection = new Map<string, string>(); let index = 0;
  for (const key of [...keys]) if (safeText(key) !== key) {
    let projected: string; do {
      if (index >= limits.maximumNodes) throw new InputError("Response observation aliases exceed their structural budget", "responses_observation_aliases_unavailable");
      projected = String(index++);
    } while (keys.has(projected) || safeText(projected) !== projected);
    keys.add(projected); keyProjection.set(key, projected);
  }
  const mapKey = (key: string, location?: StringValueLocation) => envelope && location?.path.length === 1 ? key : keyProjection.get(key) ?? key;
  const renderArguments = (parsed: unknown): string => JSON.stringify(mapJsonValues(parsed, (leaf, nested) =>
    typeof nested.path.at(-1) === "string" && isSensitiveKeyName(String(nested.path.at(-1))) ? marker : typeof leaf === "string" ? safeText(leaf) : leaf, key => mapKey(key)));
  const redact = (item: unknown, location: StringValueLocation): unknown => {
    if (sensitive(item, location) && item !== null) return marker;
    if (typeof item !== "string") return item;
    const parsed = argumentsByPath.get(JSON.stringify(location.path));
    if (parsed !== undefined) {
      if (trace && location.path[0] === "response") trace.withhold();
      return renderArguments(parsed);
    }
    if (held.includes(item)) return marker;
    if (slot(location) === "identity") return safeIdentity(item);
    return safeText(item);
  };
  if (native !== undefined) trace?.withhold();
  const observed = trace === undefined ? mapJsonValues(visible, redact, mapKey) : mapJsonValues(visible,
    (item, location) => trace.value(item, redact(item, location), location),
    (key, location) => trace.key(mapKey(key, location)));
  if (!envelope) return deepFreeze(observed) as SnapshotJsonValue;
  const result = observed as Record<string, unknown>, rawHeaders = record!.headers as Record<string, string>;
  const selected = options.selectedHeaders ?? Object.keys(rawHeaders);
  const safeHeaders = result.headers as Record<string, string>;
  const headers = Object.fromEntries(selected.filter(name => Object.hasOwn(rawHeaders, name)).map(name => [mapKey(name), safeHeaders[mapKey(name)]!]));
  const display = native === undefined ? undefined : {
    content: safeText(native.content), refusal: safeText(native.refusal), reasoning: safeText(native.reasoning), model: safeIdentity(native.model),
    finishReason: safeText(native.finishReason), truncated: native.truncated, usage: native.usage,
    toolCalls: native.toolCalls.map(call => ({ id: safeIdentity(call.id), type: "function" as const, function: { name: safeIdentity(call.function.name),
      arguments: argumentsByText.has(call.function.arguments) ? renderArguments(argumentsByText.get(call.function.arguments)) : safeText(call.function.arguments) } })),
  };
  const rawError = isPlainObject(record!.response) && isPlainObject(record!.response.error) ? record!.response.error : record!.response;
  const diagnostic = isPlainObject(rawError) ? Object.fromEntries(["message", "code", "type"].flatMap(key => typeof rawError[key] === "string" ? [[key, safeText(rawError[key])]] : []))
    : typeof rawError === "string" ? { message: safeText(rawError) } : undefined;
  return deepFreeze({ headers, ...(Object.hasOwn(result, "response") ? { response: result.response as SnapshotJsonValue } : {}),
    ...(display === undefined ? {} : { display }), ...(diagnostic === undefined ? {} : { diagnostic }) });
}

/** Private trace of the same mapJsonValues call. Only ordinal rows survive verification against the actual output. */
class BodyProjectionTrace {
  private complete = true;
  private mappedKey = "";
  private readonly parents: number[] = [];
  private readonly nodes: {
    parent: number | null; sourceOrdinal: number | null; edge: string; children: number;
    kind: ResponseBodyOccurrence["kind"]; scalar: unknown;
  }[] = [];

  withhold(): void { this.complete = false; }

  key(projected: string): string {
    this.mappedKey = projected;
    return projected;
  }

  value(source: unknown, projected: unknown, { path }: StringValueLocation): unknown {
    if (!this.complete || path[0] !== "response") return projected;
    // Strings may change only through the actual canonical redactor passed by the caller.
    if (typeof source !== "string" && !Object.is(source, projected)) {
      this.withhold();
      return projected;
    }
    const kind = bodyNodeKind(source);
    const depth = path.length - 1;
    const parent = depth === 0 ? null : this.parents[depth - 1]!;
    const sourceOrdinal = parent === null ? null : this.nodes[parent]!.children++;
    const edge = parent !== null && this.nodes[parent]!.kind === "array" ? String(path.at(-1)) : this.mappedKey;
    this.parents[depth] = this.nodes.length;
    this.nodes.push({ parent, sourceOrdinal, edge, children: 0, kind, scalar: kind === "object" || kind === "array" ? undefined : projected });
    return projected;
  }

  finish(body: SnapshotJsonValue | undefined): readonly ResponseBodyOccurrence[] | null {
    if (!this.complete || body === undefined || this.nodes.length === 0) return null;
    type Member = { ordinal: number; value: SnapshotJsonValue };
    const members: Map<string, Member>[] = [];
    const result: ResponseBodyOccurrence[] = [];
    for (const node of this.nodes) {
      const { parent, sourceOrdinal, kind } = node;
      const member = parent === null ? { ordinal: null, value: body } : members[parent]?.get(node.edge);
      if (member === undefined || bodyNodeKind(member.value) !== kind) return null;
      if (parent !== null) {
        if (this.nodes[parent]!.kind === "array" && member.ordinal !== sourceOrdinal) return null;
        members[parent]!.delete(node.edge);
      }
      if (member.value !== null && typeof member.value === "object") {
        const entries = Object.entries(member.value);
        if (entries.length !== node.children) return null;
        members[result.length] = new Map(entries.map(([key, value], ordinal) => [key, { ordinal, value }]));
      } else if (!Object.is(member.value, node.scalar)) return null;
      result.push({ parent, sourceOrdinal, projectedOrdinal: member.ordinal, kind });
    }
    return result;
  }
}

function bodyNodeKind(value: unknown): ResponseBodyOccurrence["kind"] {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value as "object" | "string" | "number" | "boolean";
}

/** Sensitive-key vocabulary includes token counts; native count slots use the canonical protocol schema. */
function isNativeUsage(value: unknown, { path, ancestors }: StringValueLocation): boolean {
  const root = ancestors[0];
  if (!root || typeof root !== "object" || !("object" in root)) return false;
  if (path[0] === "usage" && ["response", "response.compaction"].includes(String(root.object))) return isResponseUsageValue(path.slice(1), value);
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return false;
  if (root.object === "response.input_tokens") return path.length === 1 && path[0] === "input_tokens";
  if (!["response", "response.compaction"].includes(String(root.object))) return false;
  if (path.length === 1 && path[0] === "max_output_tokens") return true;
  return false;
}

/** Documented numeric/duration headers remain telemetry, never a blanket token-key exception. */
function isRateLimitHeaderValue(name: string, value: string): boolean {
  if (/^x-ratelimit-(?:limit|remaining)-(?:requests|(?:project-)?tokens)$/iu.test(name)) return /^\d+$/u.test(value);
  if (/^x-ratelimit-reset-(?:requests|(?:project-)?tokens)$/iu.test(name)) return /^(?:\d+(?:\.\d+)?(?:ms|s|m|h|d))+$/u.test(value);
  return false;
}
