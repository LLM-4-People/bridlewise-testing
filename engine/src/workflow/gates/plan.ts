/**
 * The suite-planning consumer from #67, using the supported web weight reader.
 * Inter-suite allocation is by file count. Historical web durations balance
 * files within web cells; Engine stays unmeasured. The package-free packer is
 * shared with the existing production script. This is not a gate executor,
 * workflow generator, qualification receipt or reuse-attestation producer.
 */
import { InputError } from "../../kernel/errors.ts";
import { canonicalHash, deepFreeze } from "../../kernel/integrity.ts";
import type { ShardPopulation } from "../../../../scripts/test-shard-manifest.mjs";
import { GATE_CATALOGUE, MAX_SHARDS, gateById, type PlanningGate, type Population } from "./catalogue.ts";
import { packSuiteFiles } from "./packing.ts";

export type PopulationListing = Readonly<{ population: Population; files: readonly string[]; excluded: ShardPopulation["excluded"] }>;
export type PopulationWeights = Readonly<{
  population: Population;
  basis: "unmeasured" | "historical-duration";
  unit: "file-count" | "wall-ms";
  measuredHeadSha?: string;
  measuredAt?: string;
  unmeasured: readonly string[];
  stale: readonly string[];
}>;
export type ShardCell = Readonly<{
  cell: string; gate: string; population: Population; index: number; of: number;
  title: string; weight: number; unit: PopulationWeights["unit"]; files: readonly string[];
}>;
export type GatePlan = Readonly<{
  catalogueDigest: string; headSha: string; treeId: string;
  weights: Readonly<{ allocationBasis: "file-count"; populations: readonly PopulationWeights[] }>;
  gates: readonly PlanningGate[]; populations: readonly PopulationListing[]; cells: readonly ShardCell[];
}>;
export type PlanInputs = Readonly<{
  headSha: string; treeId: string; populations: readonly PopulationListing[];
  catalogue?: readonly PlanningGate[]; shardBudget?: number; webWeights?: ShardPopulation;
}>;

export function catalogueDigest(catalogue: readonly PlanningGate[] = GATE_CATALOGUE): string {
  return canonicalHash(catalogue);
}

/** The original allocation rule, applied only to comparable file counts. */
export function allocateShards(suites: readonly Readonly<{ id: string; files: number }>[], budget: number): ReadonlyMap<string, number> {
  if (!Number.isSafeInteger(budget) || budget < suites.length || suites.length === 0) throw new InputError("a shard budget covers every nonempty suite", "gate_plan_invalid");
  if (suites.some((suite) => !Number.isSafeInteger(suite.files) || suite.files < 1) || new Set(suites.map((suite) => suite.id)).size !== suites.length) throw new InputError("suite allocations require unique nonempty populations", "gate_plan_invalid");
  const cells = new Map(suites.map((suite) => [suite.id, 1]));
  let left = budget - suites.length;
  while (left > 0) {
    const candidates = suites.filter((suite) => cells.get(suite.id)! < suite.files);
    if (candidates.length === 0) break;
    const next = candidates.reduce((best, suite) => suite.files / cells.get(suite.id)! > best.files / cells.get(best.id)! ? suite : best);
    cells.set(next.id, cells.get(next.id)! + 1);
    left -= 1;
  }
  return cells;
}

function invalid(message: string): never { throw new InputError(message, "gate_plan_invalid"); }

/** Validate a supplied reader result; never read/parse weights or derive a median here. */
function validateWebWeights(weights: ShardPopulation, listing: PopulationListing): ReadonlyMap<string, number> {
  if (typeof weights.measuredHeadSha !== "string" || !/^[0-9a-f]{7,64}$/iu.test(weights.measuredHeadSha) || typeof weights.measuredAt !== "string" || !Number.isFinite(Date.parse(weights.measuredAt))) invalid("web weights need their original measurement head and time");
  if (!Array.isArray(weights.files) || !Array.isArray(weights.excluded) || !Array.isArray(weights.unmeasured) || !Array.isArray(weights.stale)) invalid("web weights need the supported reader's population arrays");
  const wanted = new Set(listing.files);
  const values = new Map<string, number>();
  for (const file of weights.files) {
    if (file === null || typeof file !== "object" || !wanted.has(file.path) || values.has(file.path) || !Number.isSafeInteger(file.weightMs) || file.weightMs <= 0) invalid("web weights must name every supported file exactly once with a positive integer duration");
    values.set(file.path, file.weightMs);
  }
  if (values.size !== wanted.size || new Set(weights.unmeasured).size !== weights.unmeasured.length || weights.unmeasured.some((path) => typeof path !== "string" || !wanted.has(path)) || new Set(weights.stale).size !== weights.stale.length || weights.stale.some((path) => typeof path !== "string" || wanted.has(path))) invalid("web weights have a missing, duplicate or contradictory population");
  if (weights.unmeasured.length === wanted.size) invalid("web weights need at least one measured supported file");
  if (canonicalHash(weights.excluded) !== canonicalHash(listing.excluded)) invalid("web exclusions differ from the supplied population reader");
  return values;
}

export function planGates(inputs: PlanInputs): GatePlan {
  if (!/^[0-9a-f]{40}$/u.test(inputs.headSha) || !/^[0-9a-f]{40}$/u.test(inputs.treeId)) invalid("a plan names a full commit sha and tree id");
  const catalogue = inputs.catalogue ?? GATE_CATALOGUE;
  if (catalogue.length === 0 || new Set(catalogue.map((gate) => gate.id)).size !== catalogue.length || new Set(catalogue.map((gate) => gate.population)).size !== catalogue.length) invalid("a plan requires distinct suite declarations");
  if (inputs.populations.length !== catalogue.length) invalid("a plan lists exactly its selected suite populations");
  const listing = (gate: PlanningGate): PopulationListing => {
    const declared = gateById(gate.id);
    if (declared === undefined || canonicalHash(gate) !== canonicalHash(declared)) invalid("a plan uses the declared suite catalogue");
    if (gate.split !== "files" || (gate.population !== "web-tests" && gate.population !== "engine-tests")) invalid("a suite names a supported file-split population");
    const found = inputs.populations.filter((entry) => entry.population === gate.population);
    if (found.length !== 1 || !Array.isArray(found[0]!.files) || found[0]!.files.length === 0 || found[0]!.files.some((path) => typeof path !== "string" || path.length === 0) || new Set(found[0]!.files).size !== found[0]!.files.length) invalid(`suite ${gate.id}: population must contain distinct nonempty file paths`);
    return found[0]!;
  };
  const webGate = catalogue.find((gate) => gate.population === "web-tests");
  if (inputs.webWeights !== undefined && webGate === undefined) invalid("web weights need the web suite population");
  const webWeights = inputs.webWeights === undefined ? undefined : validateWebWeights(inputs.webWeights, listing(webGate!));
  const allocation = allocateShards(catalogue.map((gate) => ({ id: gate.id, files: listing(gate).files.length })), inputs.shardBudget ?? MAX_SHARDS);
  const cells: ShardCell[] = [];
  const bases: PopulationWeights[] = [];
  for (const gate of catalogue) {
    const population = listing(gate);
    const measured = gate.population === "web-tests" && webWeights !== undefined;
    const unit = measured ? "wall-ms" : "file-count";
    bases.push(measured ? {
      population: gate.population, basis: "historical-duration", unit,
      measuredHeadSha: inputs.webWeights!.measuredHeadSha, measuredAt: inputs.webWeights!.measuredAt,
      unmeasured: [...inputs.webWeights!.unmeasured], stale: [...inputs.webWeights!.stale],
    } : { population: gate.population, basis: "unmeasured", unit, unmeasured: [...population.files], stale: [] });
    const files = population.files.map((path) => ({ path, weight: measured ? webWeights!.get(path)! : 1 }));
    const count = allocation.get(gate.id)!;
    try {
      for (const shard of packSuiteFiles(gate.id, files, count)) cells.push({ cell: `${gate.id}-${shard.index}`, gate: gate.id, population: gate.population, index: shard.index, of: count, title: `${gate.title} ${shard.index}/${count}`, weight: shard.weight, unit, files: shard.files });
    } catch (error) {
      if (error instanceof RangeError || error instanceof TypeError) invalid(error.message);
      throw error;
    }
  }
  return deepFreeze({ catalogueDigest: catalogueDigest(catalogue), headSha: inputs.headSha, treeId: inputs.treeId,
    weights: { allocationBasis: "file-count", populations: bases }, gates: catalogue.map((gate) => ({ ...gate })), populations: inputs.populations.map((entry) => ({ population: entry.population, files: [...entry.files], excluded: entry.excluded.map((exclusion) => ({ ...exclusion })) })).sort((left, right) => left.population < right.population ? -1 : left.population > right.population ? 1 : 0), cells });
}
