/**
 * The on-demand Forge command's composition over the existing one-attempt
 * observer. Configuration, credentials and source provenance are supplied by
 * the existing CLI owners before entry. No scheduler or retry loop lives here.
 */
import { z } from "zod";

import { GIT_OBJECT_NAME } from "../../git/git-port.ts";
import { deepFreeze } from "../../kernel/integrity.ts";
import type { RepositoryRegistry } from "../repository-registry.ts";
import { wrapResult, type CommandAnswer } from "../command-result.ts";
import { ForgeError } from "./codes.ts";
import { KIND_ADAPTERS } from "./live-state.ts";
import { branchTip } from "./repository-reads.ts";
import type { ForgeClient } from "./port.ts";
import { createObservationJournal } from "./observation-state.ts";
import { observeOnce, observationPassed, parseObservationScope, type ObservationScope, type ObservationReadResult } from "./observation.ts";

// An approved upstream value can omit fractions or carry an offset. Preserve
// its valid ISO representation; canonical local-clock formatting is separate.
const upstreamTimestampSchema = z.iso.datetime({ offset: true });

/** The native CLI supplies the same configured client, settings and registry. */
export type ForgeObservationCommand = Readonly<{
  client: ForgeClient;
  registry: RepositoryRegistry;
  scope: ObservationScope;
  repository: Readonly<{ owner: string; name: string }>;
  maxPages: number;
  now: () => Date;
  signal?: AbortSignal;
}>;

/**
 * Reuse the repository singleton and branch-tip readers. A missing singleton
 * or branch may be invisible; it never becomes an empty/healthy repository.
 * Other surfaces have no qualified inventory reader in this milestone and
 * are left to observeOnce's explicit unknown/not-observed result.
 */
async function defaultBranch(input: ForgeObservationCommand): Promise<ObservationReadResult> {
  input.signal?.throwIfAborted();
  const found = await KIND_ADAPTERS["repository-settings"].read({ client: input.client, organization: input.repository.owner, maxPages: input.maxPages }, {
    kind: "repository-settings", scope: { kind: "repo", repository: input.repository.name }, key: input.repository.name,
    file: "", desired: {}, unavailableOnPlan: [],
  });
  if (found === undefined) return { status: "unknown", problem: null };
  const live = found.live;
  const branch = live !== null && typeof live === "object" && !Array.isArray(live) ? (live as Readonly<Record<string, unknown>>).default_branch : undefined;
  if (typeof branch !== "string" || branch.length === 0 || branch.trim() !== branch) {
    throw new ForgeError("github_response_invalid", "The repository answered no valid default branch.", {});
  }
  if (branch !== input.scope.branch) throw new ForgeError("forge_declaration_invalid", "The configured observation branch is not the repository default branch.", { field: "observation.branch" });
  input.signal?.throwIfAborted();
  const tip = await branchTip(input.client, input.scope.repository, branch);
  if (tip === null) return { status: "unknown", problem: null };
  if (!GIT_OBJECT_NAME.test(tip.commit) || tip.committedAt !== null && !upstreamTimestampSchema.safeParse(tip.committedAt).success) {
    throw new ForgeError("github_response_invalid", "The default branch answered invalid commit metadata.", {});
  }
  return { status: "complete", payload: { branch, commit: tip.commit, committedAt: tip.committedAt },
    completeness: { pagination: "not-applicable", snapshot: "not-atomic" } };
}

/** One call from runForgeCli's --once dispatch; all outbound work follows durable start. */
export async function runForgeObservationOnce(input: ForgeObservationCommand): Promise<CommandAnswer> {
  const selected: ForgeObservationCommand = Object.freeze({ ...input, scope: parseObservationScope(input.scope),
    repository: Object.freeze({ ...input.repository }) });
  if (selected.scope.repository !== `${selected.repository.owner}/${selected.repository.name}` || selected.scope.principal !== selected.client.principal
    || selected.scope.endpoint !== selected.client.endpoint.apiUrl || selected.scope.permissions.contents !== "read" || selected.scope.permissions.metadata !== "read") {
    throw new ForgeError("forge_request_invalid", "Observation scope does not match the configured repository, client and explicit read permissions.", {});
  }
  const completion = await observeOnce({ scope: selected.scope,
    journal: createObservationJournal({ registry: selected.registry }), now: selected.now,
    readers: { defaultBranch: () => defaultBranch(selected) }, ...(selected.signal === undefined ? {} : { signal: selected.signal }) });
  return { result: wrapResult("forge", deepFreeze({ verb: "observe", mode: "once", ...completion }),
    { status: observationPassed(completion) ? "pass" : "fail" }) };
}
