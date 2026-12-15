import { canonicalHash, deepFreeze, sha256, SHA256_HEX_REGEX } from "../kernel/integrity.ts";
import { bestEffort } from "../shared/best-effort.ts";

export type OfflineCheck = Readonly<{ id: string; kind: "target" | "control" }>;
type OfflineFinding = Readonly<{ id: string; passed: boolean }>;

/** Trusted offline host ports. The executor sees only strategy and task input.
 * The independent verifier sees the resulting artifact; neither supplies the decision. */
export type OfflineTrial = Readonly<{
  taskId: string;
  input: string;
  baseline: string;
  candidate: string;
  verifier: string;
  checks: readonly OfflineCheck[];
  maxBytes: number;
  /** Known training tasks, including earlier rounds when supplied by the host. */
  trainingTaskIds?: readonly string[];
  trainingInputHashes?: readonly string[];
  execute(strategy: string, input: string): string | null;
  verify(artifact: string): readonly OfflineFinding[] | null;
}>;

type OfflineArm = Readonly<{
  strategyHash: string;
  artifactHash: string | null;
  checks: readonly OfflineFinding[] | null;
  outcome: "measured" | "unavailable" | "unverified";
}>;

export type OfflineComparison = Readonly<{
  taskHash: string | null;
  verifierHash: string | null;
  baseline: OfflineArm | null;
  candidate: OfflineArm | null;
  decision: "candidate" | "baseline" | "inconclusive";
  reason: string;
}>;

export type OfflineBudget = Readonly<{
  maxRuns?: number;
  signal?: AbortSignal;
  budgetExceeded?: () => boolean;
}>;

/** Compare two choices on one task. The host runs each port under its normal
 * resource limits. The evaluator admits at most two executions, bounds all text
 * before hashing, and retains only artifact digests and observed check results. */
export function compareOfflineTrial(trial: OfflineTrial, options: OfflineBudget = {}): OfflineComparison {
  return compareOfflineStrategies(trial, trial, options);
}

type Strategies = Pick<OfflineTrial, "baseline" | "candidate">;
export type OfflineTask = Omit<OfflineTrial, keyof Strategies>;

/** Compare a supplied strategy pair while the original host owns its ports and state. */
export function compareOfflineStrategies(
  trial: OfflineTask, { baseline, candidate }: Strategies, options: OfflineBudget = {},
  trainingTaskIds: readonly string[] | undefined = trial.trainingTaskIds,
): OfflineComparison {
  const { taskId, input, verifier, maxBytes, execute, verify } = trial;
  let taskHash: string | null = null;
  let verifierHash: string | null = null;
  const result = (decision: OfflineComparison["decision"], reason: string, before: OfflineArm | null = null, after: OfflineArm | null = null): OfflineComparison =>
    deepFreeze({ taskHash, verifierHash, baseline: before, candidate: after, decision, reason });
  const fits = (text: string, limit: number) =>
    typeof text === "string" && text.length <= limit && text.isWellFormed() && Buffer.byteLength(text) <= limit;

  let remaining = maxBytes;
  function admitText(text: string): boolean {
    if (!fits(text, remaining)) return false;
    remaining -= Buffer.byteLength(text);
    return true;
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes <= 0 || !taskId || !verifier ||
      ![taskId, input, baseline, candidate, verifier].every(admitText) ||
      !Array.isArray(trial.checks) || trial.checks.length > remaining) return result("inconclusive", "invalid-trial");

  const checks: OfflineCheck[] = [];
  const declared = new Set<string>();
  const checkBudgetStart = remaining;
  for (const check of trial.checks) {
    if (!check?.id || !admitText(check.id) || declared.has(check.id) || (check.kind !== "target" && check.kind !== "control")) {
      return result("inconclusive", "invalid-trial");
    }
    checks.push({ id: check.id, kind: check.kind });
    declared.add(check.id);
  }
  const checkIdBytes = checkBudgetStart - remaining;
  if (!checks.some(c => c.kind === "target") || !checks.some(c => c.kind === "control")) return result("inconclusive", "invalid-trial");
  taskHash = canonicalHash({ taskId, input });
  verifierHash = canonicalHash({ verifier, checks });
  const inputHash = sha256(input);
  for (const [values, needle, isDigest] of [[trainingTaskIds ?? [], taskId, false], [trial.trainingInputHashes ?? [], inputHash, true]] as const) {
    if (!Array.isArray(values) || values.length > remaining) return result("inconclusive", "invalid-trial");
    for (const value of values) {
      if (!value || !admitText(value) || (isDigest && !SHA256_HEX_REGEX.test(value))) return result("inconclusive", "invalid-trial");
      if (value === needle) return result("inconclusive", "training-task");
    }
  }
  if (options.maxRuns !== undefined && !(Number.isSafeInteger(options.maxRuns) && options.maxRuns >= 2)) {
    return result("inconclusive", "insufficient-run-budget");
  }
  let halted = false;
  function stopped(): boolean {
    halted ||= bestEffort(() => options.signal?.aborted === true || options.budgetExceeded?.() === true) !== false;
    return halted;
  }
  function readChecks(observed: readonly OfflineFinding[] | null): readonly OfflineFinding[] | null {
    if (!Array.isArray(observed) || observed.length !== checks.length) return null;
    const values = new Map<string, boolean>();
    let bytesLeft = checkIdBytes;
    for (const row of observed) {
      const id = row?.id;
      if (!fits(id, bytesLeft) || !declared.has(id) || values.has(id)) return null;
      bytesLeft -= Buffer.byteLength(id);
      const passed = row.passed;
      if (typeof passed !== "boolean") return null;
      values.set(id, passed);
    }
    return checks.map(({ id }) => ({ id, passed: values.get(id)! }));
  }
  function observe(strategy: string): OfflineArm {
    const strategyHash = sha256(strategy);
    const artifact = bestEffort(() => execute.call(trial, strategy, input));
    if (typeof artifact !== "string" || !fits(artifact, maxBytes)) {
      return { strategyHash, artifactHash: null, checks: null, outcome: "unavailable" };
    }
    const artifactHash = sha256(artifact);
    const findings = stopped() ? null : bestEffort(() => readChecks(verify.call(trial, artifact))) ?? null;
    return { strategyHash, artifactHash, checks: findings, outcome: findings === null ? "unverified" : "measured" };
  }
  const before = stopped() ? null : observe(baseline);
  const after = stopped() ? null : observe(candidate);
  if (!before?.checks || !after?.checks || stopped()) return result("inconclusive", "incomplete-pair", before, after);
  if ((baseline === candidate && before.artifactHash !== after.artifactHash) ||
      (before.artifactHash === after.artifactHash && canonicalHash(before.checks) !== canonicalHash(after.checks))) {
    return result("inconclusive", "inconsistent-evidence", before, after);
  }
  const prior = before.checks;
  const next = after.checks;
  if (checks.some((check, i) => check.kind === "control" && !prior[i]!.passed)) {
    return result("inconclusive", "baseline-control-failed", before, after);
  }
  if (checks.some((_, i) => prior[i]!.passed && !next[i]!.passed)) return result("baseline", "regression", before, after);
  if (checks.some((_, i) => !prior[i]!.passed && next[i]!.passed)) return result("candidate", "improvement", before, after);
  return result("baseline", "no-improvement", before, after);
}
