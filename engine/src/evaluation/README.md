# Evaluation

The evaluation domain: the audit matrix, requirement registry, and scenario scoring that measure the harness against its contract.

## What each file does

- `budget-calculator.ts` — the budget-calculator module.
- `cli.ts` — the cli module.
- `evaluation-config.ts` — the evaluation-config module.
- `index.ts` — the index module.
- `matrix-executor.ts` — the matrix-executor module.
- `matrix-generator.ts` — the matrix-generator module.
- `offline-trial.ts` — compares two strategies on the same task using independently checked artifacts.
- `results-writer.ts` — the results-writer module.
- `scenario-runner.ts` — the scenario-runner module.
- `scenarios.ts` — the scenarios module.
- `semantic-validators.ts` — the semantic-validators module.
- `types.ts` — the types module.

## Where it lives

The folder lives at `engine/src/evaluation/`.

## Comparing strategies offline

Call `createScenarioRunner().compareOfflineTrial(trial)` to try the incumbent
and proposed strategies on the same input. Supply the strategy descriptions,
the task input, a byte budget, named target and control checks, and the
identity of the verifier. The host supplies two functions. `execute` takes a
strategy and the input and returns its artifact. `verify` checks each artifact
against the same criteria. The host owns resource limits for those functions.

The candidate wins when it improves a target and preserves every passing
check. A tie or regression retains the incumbent. Missing or contradictory
evidence yields an inconclusive result. Include prior training task IDs and
input hashes to exclude known training examples. The result retains digests
and individual check outcomes for the pair. The
[Python fixture comparison](../../test/evaluation/scenario-runner.test.ts)
exercises two existing edge cases and a working control with the original
unittest file.

A learning round without an offline trial can simulate rules against its
training mistakes and supplied clean operations. Each proposed rule needs a
clean control of its own mistake type. The incumbent stays in place for
proposals lacking that control. The round lists these in `rulesInconclusive`
and reports control counts by type. The `ruleAdmissionBasis` distinguishes
`insufficient-evidence`, `training-simulation` and `held-out-trial`. The
simulation's false-positive rate covers all supplied clean operations and is
`null` for an empty sample. A held-out trial uses its own target and control
checks on both artifacts. Its verdict applies to that task and rule bundle.
