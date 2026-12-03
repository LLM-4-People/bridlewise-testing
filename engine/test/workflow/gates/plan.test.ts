import assert from "node:assert/strict";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { InputError } from "../../../src/kernel/errors.ts";
import { readShardPopulation } from "../../../../scripts/test-shard-manifest.mjs";
import { GATE_CATALOGUE } from "../../../src/workflow/gates/catalogue.ts";
import { planGates, type PopulationListing } from "../../../src/workflow/gates/plan.ts";
import { packShards, packSuiteFiles } from "../../../src/workflow/gates/packing.ts";
import { createTempDir } from "../../support/temp-dir.ts";

const HEAD = "a".repeat(40);
const TREE = "b".repeat(40);
function planRefused(run: () => unknown, message: string) {
  assert.throws(run, (error: unknown) => error instanceof InputError && error.code === "gate_plan_invalid" && error.message === message);
}
function readerFixture() {
  const root = createTempDir("suite-plan-reader-");
  const paths = ["tests/unit/a.test.ts", "tests/unit/b.test.ts", "tests/unit/c.test.ts", "tests/unit/d.test.ts"];
  for (const path of paths) { mkdirSync(dirname(join(root, path)), { recursive: true }); writeFileSync(join(root, path), "export {};\n"); }
  const weights = join(root, "weights.json");
  writeFileSync(weights, JSON.stringify({ schemaVersion: "bridlewise-test-shard-weights/v1", measuredHeadSha: "123abcd", measuredAt: "2026-10-20T00:00:00.000Z", weights: paths.map((path, index) => ({ path, weightMs: [90, 60, 30, 20][index] })) }));
  return { root, paths, weights, population: readShardPopulation(root, weights) };
}
function webListing(population: ReturnType<typeof readShardPopulation>): PopulationListing {
  return { population: "web-tests", files: population.files.map((file) => file.path), excluded: population.excluded };
}

test("suite planning uses actual unequal web weights from the supported reader", () => {
  const { population } = readerFixture();
  const plan = planGates({ headSha: HEAD, treeId: TREE, catalogue: [GATE_CATALOGUE[0]!], populations: [webListing(population)], webWeights: population, shardBudget: 2 });
  assert.deepEqual(plan.cells.map((cell) => cell.files), [["tests/unit/a.test.ts", "tests/unit/d.test.ts"], ["tests/unit/b.test.ts", "tests/unit/c.test.ts"]]);
  assert.deepEqual(plan.cells.map((cell) => cell.weight), [110, 90]);
  assert.equal(plan.weights.allocationBasis, "file-count");
  assert.equal(plan.weights.populations[0]!.unit, "wall-ms");
  assert.equal(plan.weights.populations[0]!.measuredHeadSha, "123abcd");
  assert.equal(plan.weights.populations[0]!.measuredAt, population.measuredAt);
  assert.notEqual(plan.weights.populations[0]!.measuredHeadSha, plan.headSha);
});

test("web duration scale never allocates Engine cells or makes Engine measured", () => {
  const { population } = readerFixture();
  const populations: PopulationListing[] = [webListing(population), { population: "engine-tests", files: ["engine/test/a.test.ts", "engine/test/b.test.ts", "engine/test/c.test.ts", "engine/test/d.test.ts"], excluded: [] }];
  const inputs = { headSha: HEAD, treeId: TREE, populations, shardBudget: 4 };
  const first = planGates({ ...inputs, webWeights: population });
  const scaled = planGates({ ...inputs, webWeights: { ...population, files: population.files.map((file) => ({ ...file, weightMs: file.weightMs * 100 })) } });
  assert.deepEqual(first.cells.map((cell) => [cell.gate, cell.of]), scaled.cells.map((cell) => [cell.gate, cell.of]));
  const engine = first.weights.populations.find((entry) => entry.population === "engine-tests")!;
  assert.equal(engine.basis, "unmeasured");
  assert.equal(engine.unit, "file-count");
  assert.equal(engine.measuredHeadSha, undefined);
  assert.equal(engine.unmeasured.length, 4);
  assert.deepEqual(planGates({ ...inputs, populations: [...populations].reverse(), webWeights: population }), first);
});

test("reader estimates, exclusions and stale entries keep their own provenance", () => {
  const fixture = readerFixture();
  const excluded = "tests/unit/excluded.test.ts";
  writeFileSync(join(fixture.root, excluded), "// @shard-exclude: host-only fixture (evidence: docs/floor/roadmap.md#snapshot)\nexport {};\n");
  const raw = JSON.parse(readFileSync(fixture.weights, "utf8"));
  raw.weights = raw.weights.slice(0, 3);
  raw.weights.push({ path: "tests/unit/stale.test.ts", weightMs: 999 });
  writeFileSync(fixture.weights, JSON.stringify(raw));
  const population = readShardPopulation(fixture.root, fixture.weights);
  const plan = planGates({ headSha: HEAD, treeId: TREE, catalogue: [GATE_CATALOGUE[0]!], populations: [webListing(population)], webWeights: population, shardBudget: 2 });
  assert.deepEqual(plan.cells.map((cell) => cell.weight), [120, 120]);
  assert.deepEqual(plan.populations[0]!.excluded, population.excluded);
  assert.deepEqual(plan.weights.populations[0]!.unmeasured, [fixture.paths[3]]);
  assert.deepEqual(plan.weights.populations[0]!.stale, ["tests/unit/stale.test.ts"]);
  assert.equal(plan.weights.populations[0]!.measuredHeadSha, population.measuredHeadSha);
  assert.equal("manifestHash" in plan.weights.populations[0]!, false, "the planner does not authenticate or emit a second population identity");
  assert.equal(plan.populations[0]!.files.includes(excluded), false);
  assert.equal(Object.isFrozen(population.excluded[0]), false, "planning must not freeze the reader's input objects");
});

test("planning refuses contradictory reader populations and invalid provenance", () => {
  const { population } = readerFixture();
  const base = { headSha: HEAD, treeId: TREE, catalogue: [GATE_CATALOGUE[0]!], populations: [webListing(population)], shardBudget: 2 };
  const durationMessage = "web weights must name every supported file exactly once with a positive integer duration";
  const populationMessage = "web weights have a missing, duplicate or contradictory population";
  const provenanceMessage = "web weights need their original measurement head and time";
  for (const [bad, message] of [
    [{ ...population, files: population.files.slice(1) }, populationMessage],
    [{ ...population, files: [population.files[0]!, ...population.files.slice(0, 3)] }, durationMessage],
    [{ ...population, files: population.files.map((file, index) => ({ ...file, weightMs: index === 0 ? 0 : file.weightMs })) }, durationMessage],
    [{ ...population, measuredHeadSha: "not-a-commit" }, provenanceMessage],
    [{ ...population, measuredAt: "not-a-date" }, provenanceMessage],
    [{ ...population, unmeasured: ["tests/unit/not-selected.test.ts"] }, populationMessage],
    [{ ...population, stale: [population.files[0]!.path] }, populationMessage],
    [{ ...population, unmeasured: population.files.map((file) => file.path) }, "web weights need at least one measured supported file"],
  ] as const) planRefused(() => planGates({ ...base, webWeights: bad }), message);
  const alteredHash = planGates({ ...base, webWeights: { ...population, hash: "0".repeat(64) } });
  assert.equal("manifestHash" in alteredHash.weights.populations[0]!, false);
  for (const files of [[""], ["same", "same"]]) planRefused(
    () => planGates({ ...base, populations: [{ ...base.populations[0]!, files }] }),
    "suite web-suite: population must contain distinct nonempty file paths",
  );
  planRefused(() => planGates({ ...base, shardBudget: 1, webWeights: { ...population, files: population.files.map((file) => ({ ...file, weightMs: Number.MAX_SAFE_INTEGER })) } }), "packed weight exceeds the safe integer range");
});

test("one packer keeps codepoint ties and input order independent and refuses invalid input", () => {
  const files = ["c", "a", "b", "d"].map((path) => ({ path, weight: 1 }));
  assert.deepEqual(packShards(files, 2), packShards([...files].reverse(), 2));
  assert.deepEqual(packShards(files, 2).map((bin) => bin.files), [["a", "c"], ["b", "d"]]);
  for (const count of [0, 1.5, 5]) assert.throws(() => packShards(files, count), (error: unknown) => error instanceof RangeError && error.message === "shard count must be between one and the file count");
  assert.throws(() => packShards([{ path: "a", weight: 1 }, { path: "a", weight: 1 }], 1), (error: unknown) => error instanceof TypeError && error.message === "packing requires distinct nonempty file paths");
  assert.throws(() => packSuiteFiles("unknown-suite", files, 2), (error: unknown) => error instanceof RangeError && error.message === "unknown file-split planning suite unknown-suite");
});
