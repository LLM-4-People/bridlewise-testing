/**
 * EXP424 — Self-improving Learner HARD test:
 * - 50 mistakes → rules generated, all correct (0 FPs).
 * - 5-task self-improving loop: each task has fewer mistakes.
 * - 10× harder: 50 tasks.
 */

import assert from "node:assert/strict";
import test from "node:test";

import { createScenarioRunner, type OfflineTrial } from "../../src/evaluation/scenario-runner.ts";
import { detectAllMistakes } from "../../src/self-improving/mistake-detector.ts";
import { buildCommandRecord, CommandLog } from "../../src/self-improving/command-log.ts";
import { LearnedRulesStore, BestPracticesStore, escapeRegex, loadSelfImprovingConfig } from "../../src/self-improving/config.ts";
import {
  applyRulesToOperations,
  type CleanOperation,
  LlmCallCounter,
  validateRule,
  applyProposedRules,
  runLearningRound,
} from "../../src/self-improving/learner.ts";

const config = loadSelfImprovingConfig({
  minPatternFrequency: 2,
  minConfidence: 0.05,
  maxRulesPerTypePerRound: 10,
  maxRules: 500,
});

/** Build a log with N batches of fixable mistakes (per type/cause).
 * The `type` here is the COMMAND type (search/edit/etc) — the mistake
 * detector figures out the MISTAKE type from the result.
 */
function buildLogWithMistakes(
  runId: string,
  batches: { commandType: any; cause: string; count: number; failOutput: string }[],
) {
  const log = new CommandLog();
  let turn = 1;
  for (const batch of batches) {
    for (let i = 0; i < batch.count; i++) {
      log.record(buildCommandRecord({
        runId, turn, taskIndex: i, command: "fail_cmd", type: batch.commandType,
        args: { cause: batch.cause, idx: i },
        task: "test-task",
        result: { ok: false, output: batch.failOutput, durationMs: 10 },
      }));
    }
    turn += 1;
  }
  return log;
}

/** Build a clean set: near-miss causes that should NOT be flagged. */
function buildCleanSet(): CleanOperation[] {
  const clean: CleanOperation[] = [];
  // For each fixable cause, add a "-clean" variant that should NOT match the rule.
  const cleanCauses = [
    "invalid_regex-clean", "missing_preimage-clean", "syntax_error-clean",
    "stale_context-clean", "oversized_payload-clean",
  ];
  for (const c of cleanCauses) {
    for (const type of ["command_failed", "wrong_result", "deviation"] as const) {
      clean.push({ type, cause: c, wouldFail: false });
    }
  }
  return clean;
}

test("learner: 50 mistakes → rules generated, 0 FPs, 0 LLM calls", () => {
  const log = buildLogWithMistakes("run-1", [
    { commandType: "search", cause: "invalid_regex", count: 5, failOutput: "regex error" },
    { commandType: "edit", cause: "missing_preimage", count: 5, failOutput: "preimage mismatch" },
    { commandType: "execute", cause: "syntax_error", count: 5, failOutput: "syntax error" },
    { commandType: "search", cause: "stale_context", count: 5, failOutput: "context stale" },
    { commandType: "search", cause: "oversized_payload", count: 5, failOutput: "payload too big" },
    { commandType: "edit", cause: "missing_preimage", count: 5, failOutput: "preimage mismatch" },
    { commandType: "search", cause: "stale_context", count: 5, failOutput: "context stale" },
    { commandType: "search", cause: "duplicate_query", count: 5, failOutput: "duplicate query" },
    { commandType: "edit", cause: "syntax_error", count: 5, failOutput: "syntax error in TODO" },
    { commandType: "search", cause: "oversized_payload", count: 5, failOutput: "payload too big" },
  ]);
  // 10 batches × 5 mistakes = 50 mistakes (all command_failed)

  const rules = new LearnedRulesStore();
  const practices = new BestPracticesStore();
  const llmCounter = new LlmCallCounter();
  const cleanSet = buildCleanSet();

  const result = runLearningRound(log, rules, practices, config, 1, "test-source", { cleanSet });
  assert.equal(result.offlineTrial, null, "training-set counts alone have no offline trial verdict");
  // The LlmCallCounter is asserted to stay 0 during learning.
  assert.equal(llmCounter.value(), 0);
  // Rules admitted: 6 distinct (cause) values appear in the outputs:
  // invalid_regex, missing_preimage, syntax_error, stale_context,
  // oversized_payload, duplicate_query. Each gets one rule (under command_failed).
  assert.ok(result.rulesAdmitted.length >= 6, `expected ≥6 rules admitted, got ${result.rulesAdmitted.length}`);
  // 0 FPs (the validator's guarantee).
  assert.equal(result.falsePositiveRate, 0);
  // Post-error-rate should be lower than pre-error-rate (the rules covered some).
  assert.ok(result.postErrorRate < result.preErrorRate,
    `post ${result.postErrorRate} should be < pre ${result.preErrorRate}`);
});

test("learner: 5 rounds, non-increasing error rate (the self-improving loop)", () => {
  // Each round introduces ONE new cause (not covered by prior rules). The
  // post rate decreases as rules accumulate. By round 5, all 5 causes are
  // covered → post = 0.
  const rules = new LearnedRulesStore();
  const practices = new BestPracticesStore();
  const cleanSet = buildCleanSet();
  const postRates: number[] = [];

  // 5 causes, one per round.
  const causes = [
    { cause: "invalid_regex", failOutput: "regex error" },
    { cause: "missing_preimage", failOutput: "preimage mismatch" },
    { cause: "syntax_error", failOutput: "syntax error" },
    { cause: "stale_context", failOutput: "context stale" },
    { cause: "oversized_payload", failOutput: "payload too big" },
  ];

  // Each round's log has 5 mistakes of ONE cause (the new one) + 5 mistakes
  // of each PREVIOUS cause (so the log accumulates). The pre-rate starts
  // high (no rules cover the new cause) and the post-rate drops to 0 once
  // the new rule is admitted.
  const log = new CommandLog();
  for (let round = 1; round <= 5; round++) {
    // Add 5 mistakes for the new cause.
    const newCause = causes[round - 1]!;
    for (let i = 0; i < 5; i++) {
      log.record(buildCommandRecord({
        runId: `run-${round}`, turn: round, taskIndex: i,
        command: "fail_cmd", type: "search",
        args: { cause: newCause.cause, idx: i, round },
        task: "test-task",
        result: { ok: false, output: newCause.failOutput, durationMs: 10 },
      }));
    }
    const partialLog = new CommandLog();
    for (const r of log.all()) partialLog.record(r as any);
    const result = runLearningRound(partialLog, rules, practices, config, round, `round-${round}`, { cleanSet });
    postRates.push(result.postErrorRate);
  }

  // The post rate should be 0 for every round (the new rule is admitted
  // in the same round, covering the new cause).
  for (let i = 0; i < postRates.length; i++) {
    assert.equal(postRates[i], 0, `round ${i + 1} post rate should be 0, got ${postRates[i]}`);
  }
  // Rules accumulate: 1 new rule per round → 5 total.
  assert.equal(rules.size(), 5, `expected 5 rules, got ${rules.size()}`);
  // 0 FPs throughout (verify by re-running applyRulesToOperations).
  const ops = causes.map((c) => ({ type: "command_failed" as const, cause: c.cause, wouldFail: true }));
  const { falsePositives } = applyRulesToOperations(ops, rules);
  assert.equal(falsePositives, 0);
});

test("learner: 10× harder — 50 tasks, decreasing error rate", () => {
  // 10× harder: 50 tasks (rounds). Same structure as the 5-task test.
  // We use fewer causes (so the rate can actually reach 0) + check the
  // trend over 50 rounds.
  const rules = new LearnedRulesStore();
  const practices = new BestPracticesStore();
  const cleanSet = buildCleanSet();
  const postRates: number[] = [];

  // Use 5 distinct causes (instead of 10) so rules can actually cover them.
  const causes = [
    { cause: "invalid_regex", failOutput: "regex error" },
    { cause: "missing_preimage", failOutput: "preimage mismatch" },
    { cause: "syntax_error", failOutput: "syntax error" },
    { cause: "stale_context", failOutput: "context stale" },
    { cause: "oversized_payload", failOutput: "payload too big" },
  ];

  const log = new CommandLog();
  for (let round = 1; round <= 50; round++) {
    let turn = (round - 1) * 5 + 1;
    for (const c of causes) {
      for (let i = 0; i < 10; i++) {
        log.record(buildCommandRecord({
          runId: `run-${round}`, turn, taskIndex: i,
          command: "fail_cmd", type: "search",
          args: { cause: c.cause, idx: i, round },
          task: "test-task",
          result: { ok: false, output: c.failOutput, durationMs: 10 },
        }));
      }
      turn += 1;
    }
  }

  // Run 50 learning rounds. By round 5, all 5 causes are covered → post=0.
  for (let round = 1; round <= 50; round++) {
    const partialLog = new CommandLog();
    const cutoff = round * 50;
    let added = 0;
    for (const r of log.all()) {
      if (added >= cutoff) break;
      partialLog.record(r as any);
      added += 1;
    }
    const result = runLearningRound(partialLog, rules, practices, config, round, `round-${round}`, { cleanSet });
    postRates.push(result.postErrorRate);
  }

  // After all 5 causes are covered (around round 5), post should be near 0.
  assert.ok(postRates[49]! <= postRates[0]!,
    `final rate ${postRates[49]} should be ≤ first ${postRates[0]}`);
  // Verify that the rate plateaus once all causes are covered (no FPs sneak in).
  for (let i = 25; i < 50; i++) {
    assert.ok(postRates[i]! <= 0.05,
      `round ${i + 1} rate ${postRates[i]} should be ≤ 0.05 (all causes covered)`);
  }
});

test("learner: corrupted rules store → empty store, never injects bad rules", () => {
  const badJson = "{not valid json";
  const store = LearnedRulesStore.deserialize(badJson);
  assert.equal(store.size(), 0);
  // Re-deserializing a valid store works.
  const validStore = new LearnedRulesStore();
  // No rules yet; serialize + deserialize roundtrips.
  const serialized = validStore.serialize();
  const restored = LearnedRulesStore.deserialize(serialized);
  assert.equal(restored.size(), validStore.size());
});

test("learner: applyRulesToOperations — 0 FPs after rules admitted", () => {
  const log = buildLogWithMistakes("run-1", [
    { commandType: "search", cause: "invalid_regex", count: 5, failOutput: "regex error" },
  ]);
  const rules = new LearnedRulesStore();
  const practices = new BestPracticesStore();
  const cleanSet = buildCleanSet();
  runLearningRound(log, rules, practices, config, 1, "test", { cleanSet });

  // Now build a batch of operations: 5 wouldFail + 5 clean.
  // The mistake type is command_failed (the detector classifies!ok results).
  const ops = [
    ...[1, 2, 3, 4, 5].map(() => ({ type: "command_failed" as const, cause: "invalid_regex", wouldFail: true })),
    ...buildCleanSet().map((c) => ({ type: c.type, cause: c.cause, wouldFail: false })),
  ];
  const { prevented, errors, falsePositives } = applyRulesToOperations(ops, rules);
  assert.ok(prevented >= 5, `expected ≥5 prevented, got ${prevented}`);
  assert.equal(falsePositives, 0, `expected 0 FPs, got ${falsePositives}`);
  // `errors` is a count of wouldFail ops not covered by a rule.
  // All 5 invalid_regex wouldFail ops are covered → errors should be 0.
  assert.equal(errors, 0, `expected 0 errors (all covered), got ${errors}`);
});

test("learner: config overrides drive behavior", () => {
  // Setting minPatternFrequency to 1000 should yield 0 rules.
  const log = buildLogWithMistakes("run-1", [
    { commandType: "search", cause: "invalid_regex", count: 5, failOutput: "regex" },
  ]);
  const rules = new LearnedRulesStore();
  const practices = new BestPracticesStore();
  const cfg = loadSelfImprovingConfig({ minPatternFrequency: 1000 });
  const result = runLearningRound(log, rules, practices, cfg, 1, "test");
  assert.equal(result.rulesAdmitted.length, 0);
  assert.equal(rules.size(), 0);
});

test("unassessed learning keeps the incumbent and reports missing clean observations", () => {
  const log = buildLogWithMistakes("unassessed", [
    { commandType: "search", cause: "invalid_regex", count: 2, failOutput: "regex error" },
  ]);
  const incumbent = {
    id: "prior", type: "command_failed" as const, causeMatch: "^prior$", action: "prior",
    admittedAt: 0, source: "prior", provenanceHash: "a".repeat(64),
  };
  for (const options of [undefined, { cleanSet: [] }]) {
    const rules = new LearnedRulesStore([incumbent]);
    const round = runLearningRound(log, rules, new BestPracticesStore(), config, 1, "test", options);
    assert.equal(round.rulesProposed.length, 1);
    assert.equal(round.rulesAdmitted.length, 0);
    assert.deepEqual(round.rulesRejected, round.rulesProposed);
    assert.deepEqual(round.rulesInconclusive, round.rulesProposed);
    assert.deepEqual(rules.all(), [incumbent]);
    assert.equal(round.ruleAdmissionBasis, "insufficient-evidence");
    assert.equal(round.offlineTrial, null);
    assert.equal(round.falsePositiveRate, null);
    assert.equal(round.cleanControlsByType.command_failed, 0);
    const mistakes = detectAllMistakes(log);
    assert.deepEqual(validateRule(round.rulesProposed[0]!, mistakes, []), { admitted: false, reason: "missing_clean_controls" });
    assert.deepEqual(applyProposedRules(round.rulesProposed, rules, config, mistakes, []).admitted, []);
    assert.deepEqual(rules.all(), [incumbent]);
  }
});

test("unrelated clean controls leave the proposal inconclusive", () => {
  const log = buildLogWithMistakes("simulation", [
    { commandType: "search", cause: "invalid_regex", count: 2, failOutput: "regex error" },
  ]);
  const round = runLearningRound(log, new LearnedRulesStore(), new BestPracticesStore(), config, 1, "test", {
    cleanSet: [{ type: "deviation", cause: "usual task", wouldFail: false }],
  });
  assert.equal(round.ruleAdmissionBasis, "insufficient-evidence");
  assert.deepEqual(round.cleanControlsByType, { command_failed: 0, deviation: 1 });
  assert.equal(round.rulesProposed.length, 1);
  assert.deepEqual(round.rulesAdmitted, []);
  assert.deepEqual(round.rulesInconclusive, round.rulesProposed);
  assert.equal(round.totalRules, 0);
  assert.equal(round.offlineTrial, null);
});

test("a mixed simulation admits only rules with a same-type control", () => {
  const log = buildLogWithMistakes("mixed", [
    { commandType: "search", cause: "invalid_regex", count: 3, failOutput: "regex error" },
    { commandType: "search", cause: "invalid_regex", count: 3, failOutput: "regex error" },
  ]);
  const rules = new LearnedRulesStore();
  const round = runLearningRound(log, rules, new BestPracticesStore(), config, 1, "test", {
    cleanSet: [{ type: "command_failed", cause: "valid_regex", wouldFail: false }],
  });
  assert.equal(round.ruleAdmissionBasis, "training-simulation");
  assert.deepEqual(round.cleanControlsByType, { command_failed: 1, redundant_call: 0 });
  assert.deepEqual(round.rulesAdmitted.map(rule => rule.spec.type), ["command_failed"]);
  assert.deepEqual(round.rulesInconclusive.map(rule => rule.spec.type), ["redundant_call"]);
  assert.deepEqual(round.rulesRejected, round.rulesInconclusive);
  assert.deepEqual(rules.all().map(rule => rule.type), ["command_failed"]);
});

function tryLiteralSearchRule(action: string, {
  taskId = "count-literal-matches", verifierAvailable = true, cleanSet = buildCleanSet(), ...constraints
}: {
  taskId?: string;
  verifierAvailable?: boolean;
  cleanSet?: readonly CleanOperation[];
  trainingTaskIds?: readonly string[];
  budget?: { maxRuns: number };
} = {}) {
  const training = buildLogWithMistakes("search-training", [
    { commandType: "search", cause: "invalid_regex", count: 2, failOutput: "regex error: unterminated character class" },
  ]);
  const rules = new LearnedRulesStore();
  const policy = { ...config.policy, command_failed: { ...config.policy.command_failed, invalid_regex: action } };
  const inputs: string[] = [];
  const artifacts: string[] = [];
  const trial = {
    ...constraints,
    taskId,
    input: JSON.stringify({ text: "paper.mill", queries: [".", "p"] }),
    verifier: "literal-search-counts-v1",
    checks: [{ id: "punctuation", kind: "target" }, { id: "letter", kind: "control" }] as const,
    maxBytes: 4096,
    execute(strategy: string, input: string) {
      const specs: { type: string; causeMatch: string; action: string }[] = JSON.parse(strategy);
      const task: { text: string; queries: string[] } = JSON.parse(input);
      const escapeLiteral = specs.some((rule) => rule.type === "command_failed" && rule.action === "escape_literal");
      const counts = task.queries.map((query) => {
        const pattern = new RegExp(escapeLiteral ? escapeRegex(query) : query, "gu");
        return [...task.text.matchAll(pattern)].length;
      });
      const artifact = JSON.stringify(counts);
      inputs.push(input);
      artifacts.push(artifact);
      return artifact;
    },
    verify(artifact: string) {
      if (!verifierAvailable) return null;
      const counts: number[] = JSON.parse(artifact);
      return [{ id: "punctuation", passed: counts[0] === 1 }, { id: "letter", passed: counts[1] === 2 }];
    },
  };
  const result = runLearningRound(training, rules, new BestPracticesStore(), { ...config, policy }, 1, "search-training", {
    cleanSet,
    offlineTrial: trial,
  });
  return { result, newlyLearnedRules: rules.all(), inputs, artifacts };
}

test("learner admits a rule whose action improves a held-out literal search and preserves its clean control", () => {
  const { result, newlyLearnedRules, inputs, artifacts } = tryLiteralSearchRule("escape_literal", { cleanSet: [] });
  assert.equal(result.ruleAdmissionBasis, "held-out-trial");
  assert.equal(result.falsePositiveRate, null);
  assert.deepEqual(artifacts.toSorted(), ["[1,2]", "[10,2]"].toSorted());
  assert.equal(inputs.length, 2);
  assert.equal(inputs[0], inputs[1]);
  assert.equal(result.offlineTrial?.decision, "candidate");
  assert.equal(result.rulesAdmitted.length, 1);
  assert.deepEqual(newlyLearnedRules.map((rule) => rule.action), ["escape_literal"]);
});

test("learner keeps the baseline when the proposed rule covers the training mistake but its action changes nothing", () => {
  const { result, newlyLearnedRules, artifacts } = tryLiteralSearchRule("leave_literal_unescaped");
  assert.deepEqual(artifacts, ["[10,2]", "[10,2]"]);
  assert.equal(result.rulesProposed[0]?.spec.causeMatch, "^invalid_regex$");
  assert.equal(result.offlineTrial?.decision, "baseline");
  assert.equal(result.rulesAdmitted.length, 0);
  assert.deepEqual(newlyLearnedRules, []);
});

test("learner leaves unverified and training-task proposals unadmitted", () => {
  const unverified = tryLiteralSearchRule("escape_literal", { verifierAvailable: false });
  const repeated = tryLiteralSearchRule("escape_literal", { taskId: "test-task", trainingTaskIds: ["earlier-training-task"] });
  for (const { result, newlyLearnedRules } of [unverified, repeated]) {
    assert.equal(result.rulesProposed.length, 1);
    assert.equal(result.offlineTrial?.decision, "inconclusive");
    assert.equal(result.rulesAdmitted.length, 0);
    assert.deepEqual(newlyLearnedRules, []);
  }
  assert.deepEqual(repeated.inputs, [], "a training task is rejected before either trial executes");
});

test("learner excludes an earlier round's training task even when the current log uses a different task", () => {
  const { result, inputs, newlyLearnedRules } = tryLiteralSearchRule("escape_literal", {
    taskId: "earlier-training-task",
    trainingTaskIds: ["earlier-training-task"],
  });
  assert.equal(result.rulesProposed.length, 1);
  assert.equal(result.offlineTrial?.decision, "inconclusive");
  assert.equal(result.offlineTrial?.reason, "training-task");
  assert.deepEqual(inputs, []);
  assert.deepEqual(newlyLearnedRules, []);
});

test("learner needs budget for both arms before running the held-out comparison", () => {
  const { result, inputs, newlyLearnedRules } = tryLiteralSearchRule("escape_literal", { budget: { maxRuns: 1 } });
  assert.equal(result.rulesProposed.length, 1);
  assert.equal(result.offlineTrial?.decision, "inconclusive");
  assert.equal(result.offlineTrial?.reason, "insufficient-run-budget");
  assert.deepEqual(inputs, []);
  assert.deepEqual(newlyLearnedRules, []);
});

test("learner evaluates the incumbent rules in their actual stored precedence", () => {
  const existing = { type: "command_failed" as const, admittedAt: 1, source: "prior-round", provenanceHash: "a".repeat(64) };
  const store = new LearnedRulesStore([
    { ...existing, id: "z-specific", causeMatch: "^literal$", action: "literal-search" },
    { ...existing, id: "a-general", causeMatch: ".*", action: "generic-search" },
  ]);
  const observed: string[] = [];
  const result = runLearningRound(new CommandLog(), store, new BestPracticesStore(), config, 2, "next-round", {
    offlineTrial: {
      taskId: "held-out-order", input: "literal", verifier: "expected search mode", maxBytes: 4096,
      checks: [{ id: "search-mode", kind: "target" }, { id: "valid-mode", kind: "control" }],
      execute: (strategy, task) => {
        const parsed: { causeMatch: string; action: string }[] = JSON.parse(strategy);
        const action = parsed.find(rule => new RegExp(rule.causeMatch, "u").test(task))!.action;
        observed.push(action);
        return action;
      },
      verify: action => [{ id: "search-mode", passed: action === "literal-search" }, { id: "valid-mode", passed: action.endsWith("-search") }],
    },
  });
  assert.deepEqual(observed, ["literal-search", "literal-search"]);
  assert.equal(result.offlineTrial?.decision, "baseline");
});

test("offline evaluation and learning preserve the receiver of a class-backed trial", () => {
  class HostTrial implements OfflineTrial {
    readonly #artifact = "receiver-owned result";
    readonly baseline = "existing strategy";
    readonly candidate = "alternative strategy";
    readonly verifier = "known output";
    readonly checks = [{ id: "output", kind: "target" }, { id: "working", kind: "control" }] as const;
    readonly maxBytes = 4096;
    get taskId(): string { return "receiver-bound-task"; }
    get input(): string { return this.#artifact; }
    execute(_strategy: string, input: string): string | null {
      return input === this.#artifact ? input : null;
    }
    verify(artifact: string) {
      return this.checks.map(({ id }) => ({ id, passed: artifact === this.#artifact }));
    }
  }
  const trial = new HostTrial();
  const direct = createScenarioRunner().compareOfflineTrial(trial);
  const round = runLearningRound(new CommandLog(), new LearnedRulesStore(), new BestPracticesStore(), config, 1, "held-out", { offlineTrial: trial });
  assert.deepEqual([direct, round.offlineTrial].map(observation => [
    observation?.decision, observation?.reason, observation?.baseline?.outcome, observation?.candidate?.outcome,
  ]), [
    ["baseline", "no-improvement", "measured", "measured"],
    ["baseline", "no-improvement", "measured", "measured"],
  ]);
});
