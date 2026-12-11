// @vitest-environment jsdom
/**
 * Finding docking (spec §4.3 / §4.5): ask answers dock unconditionally
 * (the user asked); effect-seam findings go through admission — at most
 * one, parented to the effect beat, ask-only kinds refused.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/svelte";

import {
  dockAskFinding,
  dockEffectSeamFinding,
  resetDockCounter,
} from "../../src/cockpit/flow/dock.ts";
import { appendBeat, beatCount, clearLog, windowSlice } from "../../src/cockpit/flow/log.ts";
import {
  DISMISSALS_TO_RETIRE,
  recordDismissal,
  resetAdmission,
} from "../../src/cockpit/computer/admission.ts";
import type { Beat, FindingBody } from "../../src/cockpit/flow/types.ts";
import BeatView from "../../src/cockpit/flow/Beat.svelte";
import BeatScope from "../../src/cockpit/flow/BeatScope.svelte";
import { FISHEYE_LEVELS } from "../../src/cockpit/flow/fisheye.ts";
import { parseAsk, runAsk } from "../../src/cockpit/computer/ask.ts";
import { asFinding, computeContextProjection } from "../../src/cockpit/computer/findings.ts";
import { clearCache, readKey } from "../../src/data/broker.ts";
import { clearProvenance, provenanceFor } from "../../src/data/ledger.ts";
import { PAST_VIEW_UNSUPPORTED_CODE, plantHead, returnToLive } from "../../src/data/asof.ts";
import { consumeShellViewRequest } from "../../src/cockpit/shell/view-request.ts";
import type { HybridSearchResult } from "../../engine/src/intelligence/symbol-search.ts";

const realFetch = globalThis.fetch;
const SEARCH_ROOT = "/searched-project";
const SEARCH_AS_OF = 1_700_000_000_000;

const SEARCH: HybridSearchResult = {
  // The server's order is authoritative, even if a client could sort these
  // names or scores differently. This test must catch such a second ranker.
  results: [
    { filePath: "src/zeta.ts", score: 0.2, matchedFields: ["name"], symbol: {
      name: "zetaHandler", kind: "function", visibility: "exported", exported: true,
      location: { filePath: "src/zeta.ts", line: 17, column: 1 },
      async: false, generator: false, parameterCount: 0, modifiers: [],
    } },
    { filePath: "src/alpha.ts", score: 0.9, matchedFields: ["name"], symbol: {
      name: "alphaHandler", kind: "function", visibility: "exported", exported: true,
      location: { filePath: "src/alpha.ts", line: 8, column: 1 },
      async: false, generator: false, parameterCount: 0, modifiers: [],
    } },
  ],
  queryClass: "specific", bm25Weight: 0.6, fuzzyWeight: 0.4,
  biasDetected: false, sealFired: false,
};

function serveSearch(data: unknown = SEARCH, asOf: number | null = SEARCH_AS_OF): void {
  globalThis.fetch = vi.fn(async () => new Response(JSON.stringify({
    data,
    meta: { etag: 'W/"symbol-fixture"', ...(asOf === null ? {} : { asOf }) },
  }), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
}

async function askForSymbols(query = "request handler") {
  const parsed = parseAsk(`? symbols ${query}`);
  expect(parsed.ok).toBe(true);
  if (!parsed.ok) throw new Error(parsed.hint);
  return runAsk(parsed.parsed, SEARCH_ROOT);
}

function mountFinding(beat: Beat, level: (typeof FISHEYE_LEVELS)[number] = "full") {
  return render(BeatView, { props: {
    beat, fisheye: { level, reason: "fixture input" }, focused: true, onChain: false,
    expanded: false, projectPath: SEARCH_ROOT,
    onfocusbeat: () => undefined, onoverridebeat: () => undefined,
    onopenbeat: () => undefined, onexpandbeat: () => undefined,
  } });
}

function finding(kind: string, sentence = "computed sentence"): FindingBody {
  return {
    sentence,
    findingKind: kind,
    derivation: {
      method: "test join",
      steps: [{ source: "test", sourceId: "test.block", count: 2 }],
      asOf: 10,
    },
  };
}

function effectBeat(): Beat {
  return {
    id: "fx-1",
    kind: "effect",
    parentId: "tool-1",
    turnIndex: 3,
    at: 1,
    abnormal: false,
    bleed: true,
    verbs: [],
    effect: { path: "x.ts", producedBy: "tool-1" },
  };
}

beforeEach(() => {
  clearLog();
  resetAdmission();
  resetDockCounter();
  clearCache();
  clearProvenance();
  returnToLive();
  consumeShellViewRequest();
});

afterEach(() => {
  cleanup();
  globalThis.fetch = realFetch;
  clearCache();
  clearProvenance();
  returnToLive();
  clearLog();
  consumeShellViewRequest();
  vi.restoreAllMocks();
});

describe("dockAskFinding", () => {
  test("docks at the end of the flow with the last beat's turn index", () => {
    appendBeat(effectBeat());
    const beat = dockAskFinding(finding("ask-answer"));
    expect(beat.kind).toBe("finding");
    expect(beat.turnIndex).toBe(3);
    expect(windowSlice(0, beatCount()).at(-1)!.id).toBe(beat.id);
  });

  test("keeps the finding's existing actions on the rendered beat", () => {
    const actions = [{ id: "fixture.open", label: "open result", wired: true, run: () => undefined }];
    const seed = finding("ask-answer");
    const computed = { ...seed, derivation: {
      kind: "measured" as const,
      method: seed.derivation.method,
      steps: seed.derivation.steps,
      asOf: seed.derivation.asOf,
    }, verbs: actions };
    const beat = dockAskFinding(asFinding(computed, "ask-answer"));
    expect(beat.verbs).toBe(actions);
    expect(beat.finding?.verbs).toBe(actions);
  });
});

describe("indexed symbol questions use the existing finding and editor doors", () => {
  test("uses the Broker's whole query and server time without reranking", async () => {
    serveSearch();
    const computed = await askForSymbols();
    const recorded = provenanceFor(readKey("code.search", { path: SEARCH_ROOT, q: "request handler" }));
    expect(recorded?.block).toBe("code.search");
    expect(computed.derivation.asOf).toBe(SEARCH_AS_OF);
    expect(computed.sentence).toContain("2 indexed");
    expect(computed.sentence).toContain("zetaHandler");
    expect(computed.sentence).toContain("src/zeta.ts:17");
    expect(computed.sentence).toMatch(/limited|capped/i);
    expect(computed.verbs?.map((verb) => verb.label)).toEqual([
      "open zetaHandler — src/zeta.ts:17",
      "open alphaHandler — src/alpha.ts:8",
    ]);
    await computed.verbs?.[1]?.run?.();
    // A retained answer cannot accidentally open another project's same
    // relative filename after the reader switches projects.
    expect(consumeShellViewRequest()).toEqual({ kind: "room", id: "editor", path: `${SEARCH_ROOT}/src/alpha.ts` });
  });

  test("zero results mean no returned indexed matches, not absent code", async () => {
    serveSearch({ ...SEARCH, results: [] });
    const computed = await askForSymbols();
    expect(computed.sentence).toContain("No indexed symbol matches returned");
    expect(computed.sentence).toMatch(/limited|indexed code/i);
    expect(computed.verbs).toEqual([]);
    expect(computed.derivation.steps[0]?.count).toBe(0);
  });

  test("a confidence signal preserves the complete returned ranking", async () => {
    serveSearch({ ...SEARCH, sealFired: true, biasDetected: true });
    const computed = await askForSymbols();
    expect(computed.sentence).not.toContain("stopped early");
    expect(computed.derivation.method).toContain("confidence threshold");
    expect(computed.verbs?.map((verb) => verb.label)).toEqual([
      "open zetaHandler — src/zeta.ts:17",
      "open alphaHandler — src/alpha.ts:8",
    ]);
    expect(computed.derivation.method).toMatch(/bias/i);
  });

  test("malformed output and missing production time never become zero matches", async () => {
    serveSearch({ unexpected: [] });
    await expect(askForSymbols()).rejects.toMatchObject({ code: "malformed_envelope" });
    clearCache();
    serveSearch(SEARCH, null);
    await expect(askForSymbols()).rejects.toMatchObject({ code: "missing_as_of" });
  });

  test("a past-view question retains the Broker's honest refusal", async () => {
    serveSearch();
    plantHead(SEARCH_AS_OF - 1);
    await expect(askForSymbols()).rejects.toMatchObject({ code: PAST_VIEW_UNSUPPORTED_CODE });
    expect(globalThis.fetch).not.toHaveBeenCalled();
  });

  for (const level of FISHEYE_LEVELS) {
    test(`all ranked locations stay actionable at the ${level} input level`, async () => {
      serveSearch();
      const beat = dockAskFinding(asFinding(await askForSymbols(), "ask-answer"));
      const { container } = mountFinding(beat, level);
      // The fisheye owner keeps findings full at every input level. The
      // renderer must therefore keep every action, not only a ghost primary.
      const actions = [...container.querySelectorAll<HTMLButtonElement>('button[data-verb-id^="code.search.open/"]')];
      expect(actions.map((button) => button.textContent)).toEqual(beat.verbs.map((verb) => verb.label));
      expect(actions).toHaveLength(SEARCH.results.length);
      actions[1]!.focus();
      expect(document.activeElement).toBe(actions[1]);
      await fireEvent.click(actions[1]!);
      expect(consumeShellViewRequest()).toEqual({ kind: "room", id: "editor", path: `${SEARCH_ROOT}/src/alpha.ts` });
    });
  }

  test("the finding's scope sheet keeps the same ranked actions", async () => {
    serveSearch();
    const beat = dockAskFinding(asFinding(await askForSymbols(), "ask-answer"));
    const { container } = render(BeatScope, { props: { beat, projectPath: SEARCH_ROOT } });
    const actions = [...container.querySelectorAll<HTMLButtonElement>('button[data-verb-id^="code.search.open/"]')];
    expect(actions.map((button) => button.textContent)).toEqual(beat.verbs.map((verb) => verb.label));
    await fireEvent.click(actions[0]!);
    expect(consumeShellViewRequest()).toEqual({ kind: "room", id: "editor", path: `${SEARCH_ROOT}/src/zeta.ts` });
  });

  test("projection in the query, symbol and file remains renderable source data", async () => {
    const first = SEARCH.results[0]!;
    serveSearch({ ...SEARCH, results: [{
      ...first, filePath: "src/projection.ts",
      symbol: { ...first.symbol, name: "projection", location: { filePath: "src/projection.ts", line: 17, column: 1 } },
    }] });
    const computed = await askForSymbols("projection");
    const beat = dockAskFinding(asFinding(computed, "ask-answer"));
    const row = mountFinding(beat);
    expect(row.container.textContent).toContain("projection at src/projection.ts:17");
    await fireEvent.click(row.container.querySelector<HTMLButtonElement>('button[data-verb-id="finding.derivation"]')!);
    expect(row.container.querySelector(".derivation")?.textContent).toContain("candidate matches");
    const sheet = render(BeatScope, { props: { beat, projectPath: SEARCH_ROOT } });
    expect(sheet.container.textContent).toContain("projection at src/projection.ts:17");
    await fireEvent.click(sheet.container.querySelector<HTMLButtonElement>('button[data-verb-id="finding.derivation"]')!);
    expect(sheet.container.querySelector(".derivation")?.textContent).toContain("candidate matches");
    expect(sheet.container.querySelector('button[data-verb-id="code.search.open/0"]')).not.toBeNull();
    expect(computed.derivation.kind).toBe("measured");
  });

  test("the real context projection still renders its label and measured window", async () => {
    const computed = computeContextProjection([
      { contextTokens: 1_000, contextTokenLimit: 10_000, at: SEARCH_AS_OF - 1_000 },
      { contextTokens: 2_000, contextTokenLimit: 10_000, at: SEARCH_AS_OF },
    ]);
    expect(computed).not.toBeNull();
    if (computed === null) throw new Error("the growing measured context must project");
    const beat = dockAskFinding(asFinding(computed, "context-projection"));
    const sheet = render(BeatScope, { props: { beat, projectPath: SEARCH_ROOT } });
    expect(sheet.container.textContent).toContain("projection from your last 2 runs");
    await fireEvent.click(sheet.container.querySelector<HTMLButtonElement>('button[data-verb-id="finding.derivation"]')!);
    expect(sheet.container.querySelector(".derivation")?.textContent).toContain("averaged the growth");
    expect(computed.derivation.window).toContain("last 2 runs");
    expect(computed.derivation.kind).toBe("projection");
  });
});

describe("dockEffectSeamFinding", () => {
  test("docks one finding parented to the effect beat", () => {
    appendBeat(effectBeat());
    const docked = dockEffectSeamFinding("fx-1", [{ finding: finding("impact-reach") }]);
    expect(docked).not.toBeNull();
    expect(docked!.parentId).toBe("fx-1");
    expect(docked!.turnIndex).toBe(3);
  });

  test("refuses when the host beat is unknown", () => {
    expect(dockEffectSeamFinding("nope", [{ finding: finding("impact-reach") }])).toBeNull();
  });

  test("an ask-only (dismissal-retired) kind never self-docks at the seam", () => {
    appendBeat(effectBeat());
    for (let i = 0; i < DISMISSALS_TO_RETIRE; i += 1) recordDismissal("impact-reach");
    expect(dockEffectSeamFinding("fx-1", [{ finding: finding("impact-reach") }])).toBeNull();
    expect(beatCount()).toBe(1);
  });
});
