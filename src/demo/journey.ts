/** Pure navigation over the published guide and canonical projected record addresses. */
import type { Beat } from "../cockpit/flow/types.ts";
import { ClientError } from "../data/errors.ts";
import type { PublicReplay } from "./replay.ts";

type GuideStep = PublicReplay["guide"]["steps"][number];
export type JourneyProjection = Readonly<{
  steps: readonly GuideStep[];
  /** The first declared guide message previews the task before navigation starts. */
  previewBeatId: string;
  focusBeatIds: readonly string[];
  stageByBeatId: ReadonlyMap<string, number>;
  messageToBeat: ReadonlyMap<string, string>;
}>;
export type JourneyState =
  | Readonly<{ phase: "ready" }>
  | Readonly<{ phase: "active"; selectedBeatId: string }>
  | Readonly<{ phase: "complete"; selectedBeatId: string }>;
export type JourneyAction =
  | Readonly<{ type: "start" | "next" | "back" | "restart" }>
  | Readonly<{ type: "select"; beatId: string }>;
export type JourneyView = Readonly<{
  selectedBeatId: string | null;
  step: GuideStep | null;
  stageIndex: number | null;
  stepNumber: number;
  stepCount: number;
  canStart: boolean;
  canBack: boolean;
  canNext: boolean;
  finishing: boolean;
  nextTitle: string | null;
}>;

/**
 * Compile once after the PublicReplay validator and canonical projection.
 * addressOf is the canonical ingest export supplied by the host. This pure
 * module does not import ingestion's store graph or repeat its ID formatting.
 */
export function createJourneyProjection(
  record: PublicReplay,
  beats: readonly Beat[],
  addressOf: (messageId: string) => string,
): JourneyProjection {
  if (record.guide.steps.length === 0) throw new ClientError("validation_failed", "An empty guide has no journey");
  const byId = new Map<string, Beat>();
  for (const beat of beats) {
    if (byId.has(beat.id)) throw new ClientError("validation_failed", "Projected facts must have unique addresses");
    byId.set(beat.id, beat);
  }
  const messageStage = new Map<string, number>();
  for (const [index, step] of record.guide.steps.entries()) {
    for (const messageId of step.messageIds) messageStage.set(messageId, index);
  }
  const directStage = new Map<string, number>();
  const messageToBeat = new Map<string, string>();
  for (const message of record.messages) {
    const beatId = addressOf(message.id);
    const stage = messageStage.get(message.id);
    if (!byId.has(beatId) || stage === undefined) {
      throw new ClientError("validation_failed", "The admitted guide and projected messages do not match");
    }
    directStage.set(beatId, stage);
    messageToBeat.set(message.id, beatId);
  }
  const previewMessageId = record.guide.steps[0]!.messageIds[0];
  const previewBeatId = previewMessageId === undefined ? undefined : messageToBeat.get(previewMessageId);
  if (previewBeatId === undefined) throw new ClientError("validation_failed", "The guide's task preview has no projected message");
  const stageByBeatId = new Map<string, number>();
  for (const beat of beats) {
    const visited = new Set<string>();
    let cursor: Beat | undefined = beat;
    let stage: number | undefined;
    while (cursor !== undefined) {
      if (visited.has(cursor.id)) throw new ClientError("validation_failed", "A projected fact has cyclic parentage");
      visited.add(cursor.id);
      stage = directStage.get(cursor.id);
      if (stage !== undefined) break;
      cursor = cursor.parentId === null ? undefined : byId.get(cursor.parentId);
    }
    if (stage === undefined) throw new ClientError("validation_failed", "A projected fact has no covered source message");
    stageByBeatId.set(beat.id, stage);
  }
  return Object.freeze({
    steps: record.guide.steps,
    previewBeatId,
    focusBeatIds: Object.freeze(record.guide.steps.map((step) => {
      const messageBeatId = addressOf(step.focusMessageId);
      if (step.focusKind === undefined) return messageBeatId;
      const matches = beats.filter((beat) => beat.parentId === messageBeatId && beat.kind === step.focusKind);
      if (matches.length !== 1) throw new ClientError("validation_failed", "A guide derived focus must resolve to one actual projected fact");
      return matches[0]!.id;
    })),
    stageByBeatId,
    messageToBeat,
  });
}

const COMPLETE_PREFIX = "complete=";

/** Public message links, exact beat links and completed journeys use the same projection. */
export function initialJourney(hash: string, projection: JourneyProjection): JourneyState {
  const fragment = hash.replace(/^#/u, "");
  if (fragment.length === 0) return { phase: "ready" };
  let selectedBeatId: string | undefined;
  try {
    if (fragment.startsWith(COMPLETE_PREFIX)) {
      const complete = { phase: "complete", selectedBeatId: decodeURIComponent(fragment.slice(COMPLETE_PREFIX.length)) } as const;
      return journeyHash(complete, projection) === `#${fragment}` ? complete : { phase: "ready" };
    }
    selectedBeatId = fragment.startsWith("message=")
      ? projection.messageToBeat.get(decodeURIComponent(fragment.slice("message=".length)))
      : decodeURIComponent(fragment);
  } catch (error) {
    if (error instanceof URIError || (error instanceof ClientError && error.code === "validation_failed")) {
      return { phase: "ready" };
    }
    throw error;
  }
  return selectedBeatId !== undefined && projection.stageByBeatId.has(selectedBeatId)
    ? { phase: "active", selectedBeatId }
    : { phase: "ready" };
}

function stageOf(state: JourneyState, projection: JourneyProjection): number | null {
  if (state.phase === "ready") return null;
  if (state.phase !== "active" && state.phase !== "complete") throw new ClientError("validation_failed", "Unknown journey phase");
  const index = projection.stageByBeatId.get(state.selectedBeatId);
  if (index === undefined) throw new ClientError("validation_failed", "The selected fact is outside this public guide");
  if (state.phase === "complete" && index !== projection.steps.length - 1) {
    throw new ClientError("validation_failed", "A complete journey must select its final stage");
  }
  return index;
}

export function journeyHash(state: JourneyState, projection: JourneyProjection): string {
  stageOf(state, projection);
  if (state.phase === "ready") return "";
  const prefix = state.phase === "complete" ? COMPLETE_PREFIX : "";
  try {
    return `#${prefix}${encodeURIComponent(state.selectedBeatId)}`;
  } catch (error) {
    if (error instanceof URIError) throw new ClientError("validation_failed", "The selected fact has no encodable journey address");
    throw error;
  }
}

function focusAt(index: number, projection: JourneyProjection): JourneyState {
  const selectedBeatId = projection.focusBeatIds[index];
  if (selectedBeatId === undefined) throw new ClientError("validation_failed", "The journey has no focus at this stage");
  return { phase: "active", selectedBeatId };
}

export function transitionJourney(
  state: JourneyState,
  action: JourneyAction,
  projection: JourneyProjection,
): JourneyState {
  const index = stageOf(state, projection);
  switch (action.type) {
    case "restart": return state.phase === "ready" ? state : { phase: "ready" };
    case "start": return focusAt(0, projection);
    case "select": {
      if (!projection.stageByBeatId.has(action.beatId)) throw new ClientError("validation_failed", "The selected fact is outside this public guide");
      // A notification of the already selected fact preserves completion.
      if (state.phase !== "ready" && state.selectedBeatId === action.beatId) return state;
      return { phase: "active", selectedBeatId: action.beatId };
    }
    case "next":
      if (state.phase !== "active" || index === null) return state;
      return index + 1 < projection.steps.length
        ? focusAt(index + 1, projection)
        : { phase: "complete", selectedBeatId: state.selectedBeatId };
    case "back":
      if (state.phase === "ready" || index === null) return state;
      if (state.phase === "complete") return { phase: "active", selectedBeatId: state.selectedBeatId };
      return index === 0 ? { phase: "ready" } : focusAt(index - 1, projection);
    default: throw new ClientError("validation_failed", "Unknown journey action");
  }
}

export function journeyView(state: JourneyState, projection: JourneyProjection): JourneyView {
  const index = stageOf(state, projection);
  return {
    selectedBeatId: state.phase === "ready" ? null : state.selectedBeatId,
    step: index === null ? null : projection.steps[index]!,
    stageIndex: index,
    stepNumber: index === null ? 0 : index + 1,
    stepCount: projection.steps.length,
    canStart: state.phase === "ready",
    canBack: state.phase !== "ready",
    canNext: state.phase === "active",
    finishing: state.phase === "active" && index === projection.steps.length - 1,
    nextTitle: index === null ? null : (projection.steps[index + 1]?.title ?? null),
  };
}
