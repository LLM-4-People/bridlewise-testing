/**
 * Deterministic hierarchical conversation summary (from EXP435).
 *
 * Replaces C16 (evict-to-0%) with C09 (preserve continuity) — the LLM
 * keeps a 200-token summary of the conversation FLOW at all times.
 *
 * DESIGN:
 * 1. Record one (turn, topic) pair per turn. Topic = short keyword
 * extracted deterministically (NOT LLM-based).
 * 2. Build a hierarchical block capped at `tokenBudget`:
 * Level 0 (recent): last 10 turns, 1 line each.
 * Level 1 (medium): every 10th turn in last 100.
 * Level 2 (old): every 100th turn in last 1000.
 * Level 3 (ancient): every 1000th turn in all history.
 * 3. Block rebuilt every turn (deterministic, no LLM call) and
 * injected as a "summary" message kind (always in context).
 *
 * Recent-first: newest topics are admitted before older topics, and only
 * complete topic records that fit the serialized block are represented.
 */
import { estimateTokens, tokenize } from "./tokenizer.ts";
import { InputError } from "../../kernel/errors.ts";
import { deepFreeze } from "../../kernel/integrity.ts";

export type SummaryConfig = Readonly<{
  /** Token budget for the summary block (default 200). */
  tokenBudget: number;
  /** Lines per level: [1, 10, 100, 1000] = recent/medium/old/ancient. */
  levelSteps: readonly number[];
  /** Max chars for a topic (kept short to pack lines). */
  maxTopicChars: number;
  /** Max chars for the main topic header. */
  maxMainTopicChars: number;
}>;

const DEFAULT_SUMMARY_CONFIG: SummaryConfig = {
  tokenBudget: 200,
  levelSteps: [1, 10, 100, 1000],
  maxTopicChars: 24,
  maxMainTopicChars: 40,
};

export interface SummaryEntry {
  readonly turn: number;
  readonly topic: string;
}

type SummaryProjection = Readonly<{ block: string; turns: ReadonlySet<number> }>;

export class ConversationSummary {
  private readonly entries: SummaryEntry[] = [];
  private readonly turnIndex: Map<number, number> = new Map();
  private sorted = true;
  private readonly config: SummaryConfig;
  private mainTopic = "";
  private projection: SummaryProjection | undefined;

  constructor(config: Partial<SummaryConfig> = {}) {
    this.config = deepFreeze({
      tokenBudget: config.tokenBudget ?? DEFAULT_SUMMARY_CONFIG.tokenBudget,
      levelSteps: [...(config.levelSteps ?? DEFAULT_SUMMARY_CONFIG.levelSteps)],
      maxTopicChars: config.maxTopicChars ?? DEFAULT_SUMMARY_CONFIG.maxTopicChars,
      maxMainTopicChars: config.maxMainTopicChars ?? DEFAULT_SUMMARY_CONFIG.maxMainTopicChars,
    });
    if (this.config.tokenBudget < 32 || !Number.isFinite(this.config.tokenBudget)) {
      throw new InputError("summary.tokenBudget must be >= 32 and finite");
    }
    if (this.config.levelSteps.length === 0) {
      throw new InputError("summary.levelSteps must have at least one level");
    }
  }

  get config_(): SummaryConfig {
    return this.config;
  }

  setMainTopic(topic: string): void {
    this.mainTopic = topic.slice(0, this.config.maxMainTopicChars);
    this.projection = undefined;
  }

  recordTurn(turn: number, topic: string): void {
    this.projection = undefined;
    const cleanTopic = topic.slice(0, this.config.maxTopicChars).replace(/\s+/g, "_").toLowerCase();
    const existingIdx = this.turnIndex.get(turn);
    if (existingIdx !== undefined) {
      (this.entries as Array<{ turn: number; topic: string }>)[existingIdx]!.topic = cleanTopic;
      return;
    }
    // Append in O(1) when turns arrive in increasing order (the common case
    // for both production conversations and the probe regression tests).
    // Out-of-order turns are appended + marked unsorted; the array is
    // sorted lazily on the next ordered read (buildBlock). This collapses
    // the previous O(n^2 log n) findIndex + full-sort-per-call into O(n)
    // total for the in-order case.
    if (this.sorted && (this.entries.length === 0 || turn > this.entries[this.entries.length - 1]!.turn)) {
      this.turnIndex.set(turn, this.entries.length);
      (this.entries as Array<{ turn: number; topic: string }>).push({ turn, topic: cleanTopic });
    } else {
      this.sorted = false;
      this.turnIndex.set(turn, this.entries.length);
      (this.entries as Array<{ turn: number; topic: string }>).push({ turn, topic: cleanTopic });
    }
  }

  size(): number {
    return this.entries.length;
  }

  /**
   * Build the hierarchical summary block capped at `tokenBudget` tokens.
   * Lines are packed multiple-per-line to save tokens.
   */
  buildBlock(): string {
    return this.project().block;
  }

  /** The renderer and continuity queries share one budgeted selection. */
  private project(): SummaryProjection {
    if (this.projection !== undefined) return this.projection;
    const turns = new Set<number>();
    if (this.entries.length === 0) {
      this.projection = { block: "", turns };
      return this.projection;
    }
    this.ensureSorted();
    const maxTurn = this.entries[this.entries.length - 1]!.turn;
    const candidates = this.candidates(maxTurn);
    let next = candidates.next();
    let block = this.buildHeader(maxTurn, next.done ? undefined : next.value);
    for (; !next.done; next = candidates.next()) {
      const entry = next.value;
      if (turns.has(entry.turn)) continue;
      // Price each record, including its separator, so a partially fitting
      // row still retains its newest topics. Repeated levels cost nothing.
      const candidate = `${block}${turns.size % 6 === 0 ? "\n" : " "}T${entry.turn}:${entry.topic}`;
      if (estimateTokens(candidate) > this.config.tokenBudget) break;
      block = candidate;
      turns.add(entry.turn);
    }
    this.projection = { block, turns };
    return this.projection;
  }

  private *candidates(maxTurn: number): Generator<SummaryEntry> {
    for (const step of this.config.levelSteps) {
      if (step === undefined) continue;
      const windowStart = Math.max(1, maxTurn - step * 10 + 1);
      for (let index = this.entries.length - 1; index >= 0; index -= 1) {
        const entry = this.entries[index]!;
        if (entry.turn < windowStart) break;
        if (step === 1 || entry.turn % step === 0) yield entry;
      }
    }
  }

  private buildHeader(maxTurn: number, newest: SummaryEntry | undefined): string {
    const prefix = `[Conversation summary: T1..T${maxTurn}, ${this.entries.length} turns`;
    const header = (length: number): string => `${prefix}${length > 0 ? `; main: ${this.mainTopic.slice(0, length)}` : ""}]`;
    const newestRecord = newest === undefined ? "" : `\nT${newest.turn}:${newest.topic}`;
    // The optional main topic must leave space for the newest complete
    // record. Its configured maximum is an upper bound, not a reservation.
    let low = 0;
    let high = this.mainTopic.length;
    while (low < high) {
      const middle = Math.ceil((low + high) / 2);
      if (estimateTokens(header(middle) + newestRecord) <= this.config.tokenBudget) low = middle;
      else high = middle - 1;
    }
    return header(low);
  }

  /**
   * Check if a turn is represented in the summary at any level.
   * Used by continuity probes. O(1) after the shared projection is built.
   */
  isTurnInSummary(turn: number): boolean {
    return this.project().turns.has(turn);
  }

  /**
   * Extract a topic keyword from a user+assistant message pair
   * (deterministic, no LLM).
   */
  static extractTopic(userMessage: string, assistantMessage: string): string {
    const userTokens = tokenize(userMessage);
    const assistantTokens = tokenize(assistantMessage);
    const stop = new Set([
      "what", "did", "we", "discuss", "talk", "about", "ask", "tell", "me", "please",
      "summarize", "conversation", "so", "far", "can", "you", "help", "explain",
      "describe", "show", "list", "find", "search", "get", "give", "make", "create",
    ]);
    // First non-stop token from the user message.
    for (const t of userTokens) {
      if (!stop.has(t) && t.length > 2) return t;
    }
    // Fallback: first non-stop token from assistant.
    for (const t of assistantTokens) {
      if (!stop.has(t) && t.length > 2) return t;
    }
    // Final fallback: a token from either.
    return userTokens[0] ?? assistantTokens[0] ?? "topic";
  }

  /** Pick up to n represented turns; fractional probe counts round down. */
  pickContinuityProbeTurns(n: number, maxTurn: number): number[] {
    const candidates: number[] = [];
    const limit = Math.floor(n);
    if (!(limit > 0)) return candidates;
    for (const turn of this.project().turns) {
      if (!(turn <= maxTurn)) continue;
      candidates.push(turn);
      if (candidates.length >= limit) break;
    }
    return candidates;
  }

  clear(): void {
    this.entries.length = 0;
    this.turnIndex.clear();
    this.sorted = true;
    this.mainTopic = "";
    this.projection = undefined;
  }

  /**
   * Sort the entries array by turn (lazy) and rebuild the turn index. Only
   * invoked when out-of-order recordTurn calls left the array unsorted.
   * O(n log n) once per unordered batch instead of O(n^2 log n) per call.
   */
  private ensureSorted(): void {
    if (this.sorted) return;
    (this.entries as Array<{ turn: number; topic: string }>).sort((a, b) => a.turn - b.turn);
    this.turnIndex.clear();
    for (let i = 0; i < this.entries.length; i += 1) {
      this.turnIndex.set(this.entries[i]!.turn, i);
    }
    this.sorted = true;
  }
}
