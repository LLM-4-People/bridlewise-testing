/**
 * THE MODULE REGISTRAR: the architecture's module decisions
 * (`src/architecture-modules.ts`) agree with the tree, in their one form.
 *
 * Every source module under the source roots IS a module (the census,
 * `architectureSourcePaths`), classified by its folder unless a decision says
 * otherwise, so a new module needs nothing written (#221). The registrar
 * writes only what follows from the tree: the removal of the decision of a
 * deleted or experiment-excluded module, and the composition-root role of a
 * module that became a direct-execution entry point. What a module's source
 * says (its exports, its imports) is never written: the architecture check
 * derives it every time.
 */
import { lstatSync, readFileSync, type BigIntStats } from "node:fs";
import { resolve } from "node:path";

import type { ArchitectureModuleEntry } from "../architecture-manifest.ts";
import { atomicWriteFile } from "../filesystem/atomic-write.ts";
import { commitJournaled, recoverJournaledCommit } from "../filesystem/journaled-commit.ts";
import { sameIdentity } from "../shared/identity.ts";
import { canonicalJson, deepFreeze, sha256 } from "../kernel/integrity.ts";
import { InputError } from "../kernel/errors.ts";
import { parseSignedReport } from "./command-result.ts";
import { analyzeArchitectureSource, architectureSourcePaths } from "../../scripts/verification/architecture.ts";
import { schemaId } from "../kernel/product-identity.ts";
import {
  ARCHITECTURE_MODULES_PATH,
  architectureModuleDecisionFamilyTexts,
  architectureModuleDecisionSources,
  readArchitectureModuleDecisionFamily,
  type ArchitectureModuleDecisions,
  type ArchitectureModuleDecisionText,
} from "./architecture-module-entries.ts";

export const MODULE_REGISTRAR_SCHEMA_VERSION = schemaId("module-registrar", 4);

/** A module the registrar has to act on: a decision whose source is gone, or a detected entry point its decisions do not mark. */
export type ModuleRegistration = Readonly<{
  path: string;
  /** Is the module a direct-execution entry point (an `import.meta.url`/`process.argv` guard)? Its decisions must make it a composition root. */
  compositionRoot: boolean;
}>;

export type ModuleRegistrarPostWrite = Readonly<{
  removedModules: number;
  markedModules: number;
  clean: boolean;
}>;

export type ModuleRegistrarReport = Readonly<{
  schemaVersion: typeof MODULE_REGISTRAR_SCHEMA_VERSION;
  root: string;
  /** The census: every source module under the source roots. */
  totalSourceModules: number;
  /** The module decisions recorded (a module that is only what its folder says has none). */
  moduleDecisions: number;
  /** Decisions to remove (source deleted or experiment-excluded) or entry points to mark a composition root. */
  driftedModules: number;
  /** Whether the decisions file is byte-equal to its one form. */
  entriesCurrent: boolean;
  drift: readonly ModuleRegistration[];
  postWrite: ModuleRegistrarPostWrite | null;
  generatedAt: string;
  integrityHash: string;
}>;

export type ModuleRegistrarOptions = Readonly<{
  write?: boolean;
}>;

const REGISTRAR_JOURNAL = "architecture-module-decisions";
type SourceObservation = Readonly<{ text: string; identity: BigIntStats }>;

/** The whole family is selected by the existing source census and the pure family owner. */
function decisionSources(root: string, census: readonly string[], observations: Map<string, SourceObservation>): readonly ArchitectureModuleDecisionText[] {
  if (!census.includes(ARCHITECTURE_MODULES_PATH)) throw new InputError(`architecture module decisions not found: ${ARCHITECTURE_MODULES_PATH}`, "architecture_modules_missing");
  return architectureModuleDecisionSources(census, (path) => {
    const observation = observeSource(root, path);
    observations.set(path, observation);
    return observation.text;
  });
}

function sameDecisionSources(left: readonly ArchitectureModuleDecisionText[], right: readonly ArchitectureModuleDecisionText[]): boolean {
  const ordered = (sources: readonly ArchitectureModuleDecisionText[]) => [...sources].sort((a, b) => a.path < b.path ? -1 : a.path > b.path ? 1 : 0);
  const a = ordered(left), b = ordered(right);
  return a.length === b.length && a.every((source, index) => source.path === b[index]!.path && source.text === b[index]!.text);
}

/** The existing identity owner's full stat identity, or absence from the plain-file population. */
function sourceIdentity(root: string, path: string): BigIntStats | undefined {
  try {
    const stats = lstatSync(resolve(root, path), { bigint: true });
    return stats.isFile() ? Object.freeze(stats) : undefined;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

/** Missing snapshots never establish that two source observations agree. */
function sameSourceIdentity(left: BigIntStats | undefined, right: BigIntStats | undefined): boolean {
  return left !== undefined && right !== undefined && sameIdentity(left, right);
}

/** Bind bytes at their actual read, before any later analysis or write can reuse them. */
function observeSource(root: string, path: string): SourceObservation {
  const before = sourceIdentity(root, path);
  const text = readFileSync(resolve(root, path), "utf8");
  const after = sourceIdentity(root, path);
  if (after === undefined || !sameSourceIdentity(before, after)) throw new InputError(`architecture module source changed while it was read: ${path}`, "architecture_modules_changed");
  return { text, identity: after };
}

/** Family bytes already captured for parsing are the detector's same source observation. */
function detectedEntryPoints(root: string, census: readonly string[], identities?: Map<string, BigIntStats>, familySources: ReadonlyMap<string, SourceObservation> = new Map()): ReadonlySet<string> {
  return new Set(census.filter((path) => {
    const cached = familySources.get(path);
    let source: string;
    if (cached !== undefined) {
      if (!sameSourceIdentity(cached.identity, sourceIdentity(root, path))) throw new InputError(`architecture module source changed before analysis: ${path}`, "architecture_modules_changed");
      identities?.set(path, cached.identity);
      source = cached.text;
    } else if (identities !== undefined) {
      const observation = observeSource(root, path);
      identities.set(path, observation.identity);
      source = observation.text;
    } else {
      source = readFileSync(resolve(root, path), "utf8");
    }
    return analyzeArchitectureSource(path, source).directExecutionEntrypoint;
  }));
}

/** The one drift judgement over a census and the facts derived from that same observation. */
function registrationDrift(decisions: ArchitectureModuleDecisions, census: readonly string[], entryPoints: ReadonlySet<string>): readonly ModuleRegistration[] {
  const inCensus = new Set(census);
  const byPath = new Map(decisions.entries.map((entry) => [entry.path, entry] as const));
  const drift: ModuleRegistration[] = [
    ...decisions.entries.filter((entry) => !inCensus.has(entry.path)).map((entry) => ({ path: entry.path, compositionRoot: entry.compositionRoot === true })),
    ...[...entryPoints].filter((path) => byPath.get(path)?.compositionRoot !== true).map((path) => ({ path, compositionRoot: true })),
  ];
  return deepFreeze(drift.toSorted((left, right) => left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
}

/**
 * What the registrar has to act on under `root`: each decision whose module
 * is not in the census (deleted, or experiment-excluded), and each detected
 * entry point its decisions do not mark a composition root. One direction
 * only: a declared root the detector cannot see (a top-level program, a worker
 * entry) is kept.
 */
export function compareModuleRegistrations(
  root: string,
  decisions: ArchitectureModuleDecisions | undefined = undefined,
  census: readonly string[] | undefined = undefined,
): readonly ModuleRegistration[] {
  const paths = census ?? architectureSourcePaths(root);
  const observations = new Map<string, SourceObservation>();
  const registered = decisions ?? readArchitectureModuleDecisionFamily(decisionSources(root, paths, observations)).decisions;
  // Validate raw explicit input too, before registrationDrift constructs its lookup.
  // Rendering is only validation here: the caller's rows are not elided or replaced.
  if (decisions !== undefined) architectureModuleDecisionFamilyTexts({ decisions, leafPaths: [] });
  return registrationDrift(registered, paths, detectedEntryPoints(root, paths, undefined, observations));
}

export function generateModuleRegistrarReport(
  root: string,
  options: ModuleRegistrarOptions = {},
): ModuleRegistrarReport {
  if (options.write && recoverJournaledCommit(root, REGISTRAR_JOURNAL) === "in-progress") {
    throw new InputError("architecture module decisions have an in-progress transaction", "architecture_modules_changed");
  }
  const census = architectureSourcePaths(root);
  const observations = new Map<string, SourceObservation>();
  const sources = decisionSources(root, census, observations);
  const family = readArchitectureModuleDecisionFamily(sources);
  const decisions = family.decisions;
  const identities = options.write ? new Map<string, BigIntStats>() : undefined;
  const entryPoints = detectedEntryPoints(root, census, identities, observations);
  const drift = registrationDrift(decisions, census, entryPoints);
  const entriesCurrent = sameDecisionSources(sources, architectureModuleDecisionFamilyTexts(family));

  // Before counts describe the original observation; every write is fully
  // planned and validated before a target can be replaced.
  let postWrite: ModuleRegistrarPostWrite | null = null;
  if (options.write) {
    const update = updatedModuleDecisions(decisions, census, drift);
    const planned = architectureModuleDecisionFamilyTexts({ decisions: update.decisions, leafPaths: family.leafPaths });
    readArchitectureModuleDecisionFamily(planned);
    const changed = planned.filter((source) => observations.get(source.path)?.text !== source.text);
    const changedPaths = new Set(changed.map((source) => source.path));
    const assertPreimages = (): void => {
      for (const [path, observation] of observations) {
        const actual = observeSource(root, path);
        if (actual.text !== observation.text || !sameSourceIdentity(actual.identity, observation.identity)) throw new InputError(`architecture decisions changed before writing: ${path}`, "architecture_modules_changed");
      }
      for (const path of census) if (!sameSourceIdentity(identities?.get(path), sourceIdentity(root, path))) throw new InputError(`architecture module source changed before writing: ${path}`, "architecture_modules_changed");
    };
    const verify = (): boolean => {
      const afterObservations = new Map<string, SourceObservation>();
      const afterSources = decisionSources(root, census, afterObservations);
      const afterFamily = readArchitectureModuleDecisionFamily(afterSources);
      const afterCensus = architectureSourcePaths(root);
      const stable = census.length === afterCensus.length && census.every((path, index) => path === afterCensus[index]) &&
        census.every((path) => sameSourceIdentity(changedPaths.has(path) ? afterObservations.get(path)?.identity : identities?.get(path), sourceIdentity(root, path)));
      if (!stable || !sameDecisionSources(afterSources, planned)) return false;
      const afterEntryPoints = new Set(entryPoints);
      for (const source of afterSources) if (changedPaths.has(source.path)) {
        if (analyzeArchitectureSource(source.path, source.text).directExecutionEntrypoint) afterEntryPoints.add(source.path);
        else afterEntryPoints.delete(source.path);
      }
      return registrationDrift(afterFamily.decisions, afterCensus, afterEntryPoints).length === 0 &&
        sameDecisionSources(afterSources, architectureModuleDecisionFamilyTexts(afterFamily));
    };
    let clean: boolean;
    if (changed.length === 0) {
      clean = verify();
    } else if (family.leafPaths.length === 0) {
      // The legacy single-file path keeps its atomic write and read-back
      // report behavior, including clean:false when another source changed.
      assertPreimages();
      const source = changed[0]!;
      const written = atomicWriteFile(resolve(root, source.path), source.text);
      if (!written.success) throw new InputError(`Failed to write ${source.path}: ${written.reason ?? "unknown error"}`, "input_error");
      clean = verify();
    } else {
      assertPreimages();
      commitJournaled(root, REGISTRAR_JOURNAL, changed.map((source) => ({
        path: source.path,
        bytes: Buffer.from(source.text, "utf8"),
        mode: Number(observations.get(source.path)!.identity.mode) & 0o7777,
      })), {
        // The transaction's own later base snapshot is not our earlier
        // decision observation: recheck it after staging, before any rename.
        onPhase: (phase) => { if (phase === "staged") assertPreimages(); },
        verify: () => {
          if (!verify()) throw new InputError("architecture module decisions changed during transaction verification", "architecture_modules_changed");
        },
      });
      clean = true;
    }
    postWrite = deepFreeze({ ...update.outcome, clean });
  }

  const unsigned = {
    schemaVersion: MODULE_REGISTRAR_SCHEMA_VERSION,
    root,
    totalSourceModules: census.length,
    moduleDecisions: decisions.entries.length,
    driftedModules: drift.length,
    entriesCurrent,
    drift,
    postWrite,
    generatedAt: new Date().toISOString(),
  } as const;
  return deepFreeze({ ...unsigned, integrityHash: sha256(canonicalJson(unsigned)) } as ModuleRegistrarReport);
}

export function parseModuleRegistrarReport(value: unknown): ModuleRegistrarReport {
  return parseSignedReport<ModuleRegistrarReport>(value, MODULE_REGISTRAR_SCHEMA_VERSION, "module registrar report");
}

/**
 * The decisions with `drift` resolved — a gone module's decision removed, a
 * detected entry point marked a composition root — as a pure input to the
 * complete family render plan.
 */
function updatedModuleDecisions(
  decisions: ArchitectureModuleDecisions,
  census: readonly string[],
  drift: readonly ModuleRegistration[],
): Readonly<{ decisions: ArchitectureModuleDecisions; outcome: Omit<ModuleRegistrarPostWrite, "clean"> }> {
  const inCensus = new Set(census);
  const toMark = new Set(drift.filter((module) => inCensus.has(module.path)).map((module) => module.path));
  const removed = decisions.entries.filter((entry) => !inCensus.has(entry.path)).length;
  const kept = decisions.entries.filter((entry) => inCensus.has(entry.path));
  const marked: ArchitectureModuleEntry[] = [...toMark].map((path) => ({
    ...(kept.find((entry) => entry.path === path) ?? { path }),
    executionBoundary: "composition-root",
    compositionRoot: true,
  }));
  return {
    decisions: { defaults: decisions.defaults, entries: [...kept.filter((entry) => !toMark.has(entry.path)), ...marked] },
    outcome: deepFreeze({ removedModules: removed, markedModules: toMark.size }),
  };
}
