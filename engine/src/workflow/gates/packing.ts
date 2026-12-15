/**
 * One deterministic longest-first packer, from #67's plan and the supported
 * shard planner. Both consumers adapt their units at the boundary. No package,
 * configuration, filesystem or error-framework import belongs in this leaf:
 * the receipt merger replays it with no installed packages.
 */
import { gateById } from "./catalogue.ts";

export type WeightedFile = Readonly<{ path: string; weight: number }>;
export type PackedShard = Readonly<{ index: number; weight: number; files: readonly string[] }>;

export function validShardCount(fileCount: number, count: number): boolean {
  return Number.isSafeInteger(count) && count >= 1 && count <= fileCount;
}

/** Longest first; equal weights sort by codepoint path, then lowest bin index. */
export function packShards(files: readonly WeightedFile[], count: number): readonly PackedShard[] {
  if (!validShardCount(files.length, count)) throw new RangeError("shard count must be between one and the file count");
  const seen = new Set<string>();
  for (const file of files) {
    if (typeof file.path !== "string" || file.path.length === 0 || seen.has(file.path)) throw new TypeError("packing requires distinct nonempty file paths");
    if (!Number.isSafeInteger(file.weight) || file.weight <= 0) throw new RangeError("packing requires positive integer weights");
    seen.add(file.path);
  }
  const bins = Array.from({ length: count }, (_, offset) => ({ index: offset + 1, weight: 0, files: [] as string[] }));
  const ordered = [...files].sort((left, right) => right.weight - left.weight || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
  for (const file of ordered) {
    let lightest = bins[0]!;
    for (const bin of bins) if (bin.weight < lightest.weight) lightest = bin;
    if (!Number.isSafeInteger(lightest.weight + file.weight)) throw new RangeError("packed weight exceeds the safe integer range");
    lightest.weight += file.weight;
    lightest.files.push(file.path);
  }
  return Object.freeze(bins.map((bin) => Object.freeze({ index: bin.index, weight: bin.weight, files: Object.freeze(bin.files.sort()) })));
}

/** Production callers resolve the real catalogue entry, not a copied population. */
export function packSuiteFiles(gateId: string, files: readonly WeightedFile[], count: number): readonly PackedShard[] {
  const gate = gateById(gateId);
  if (gate === undefined || gate.split !== "files") throw new RangeError(`unknown file-split planning suite ${gateId}`);
  return packShards(files, count);
}
