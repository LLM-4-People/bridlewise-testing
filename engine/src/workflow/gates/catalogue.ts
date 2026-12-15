/**
 * Suite planning declarations carried forward from #67's gate catalogue.
 * These two suites describe planning, not the complete qualification policy.
 * Current workflows still own provider names, events, actions and execution.
 * Populations and exclusions come from their existing readers, never this table.
 * This module stays package-free for the shard receipt's assignment replay.
 */
export type Population = "web-tests" | "engine-tests";
export type PlanningGate = Readonly<{
  id: string;
  title: string;
  population: Population;
  role: "required" | "signal";
  split: "files";
}>;

/** The original planner's default cell budget; production callers supply theirs. */
export const MAX_SHARDS = 12;

export const GATE_CATALOGUE: readonly PlanningGate[] = Object.freeze([
  Object.freeze({ id: "web-suite", title: "Full suite shards", population: "web-tests", role: "required", split: "files" } as const),
  Object.freeze({ id: "engine-suite", title: "Engine suite", population: "engine-tests", role: "signal", split: "files" } as const),
]);

/** Resolve the actual planning declaration without adding a package dependency. */
export function gateById(id: string, catalogue: readonly PlanningGate[] = GATE_CATALOGUE): PlanningGate | undefined {
  return catalogue.find((gate) => gate.id === id);
}
