/** Membership-only host of the existing confined projector and GitHub store.
 * No issue face, body, status or Project field is written through this host.
 * A durable intent precedes effects; unknown outcomes remain resumable evidence.
 */
import { z } from "zod";

import { nativeObjectRepository } from "../../../git/tree-reader.ts";
import { GIT_OBJECT_NAME } from "../../../git/git-port.ts";
import { configuredGitRepository, configuredWorktreeGitPort } from "../../../git/worktree-port.ts";
import { loadPinnedConfigSnapshot } from "../../../kernel/config.ts";
import { HarnessError } from "../../../kernel/errors.ts";
import { canonicalHash, deepFreeze, sha256, sha256HexSchema } from "../../../kernel/integrity.ts";
import { compareUtf8Bytes } from "../../../kernel/ordered.ts";
import { trackedTop } from "../../evidence-store.ts";
import { repositoryRegistryArea, resolveRepositoryRegistry, type RepositoryRegistry } from "../../repository-registry.ts";
import { resolveForgeTarget } from "../../workspace-forge.ts";
import { forgeRepositoryOfRemote } from "../../workspace-forge-github.ts";
import { acquireLock, configuredLockOptions, type AcquireLockOptions, type ResourceLockHandle } from "../../resource-lock.ts";
import { configuredForgeClient } from "../configured-forge.ts";
import type { ForgeCredential } from "../port.ts";
import { repositoryIdentity } from "../repository-identity.ts";
import { branchTip } from "../repository-reads.ts";
import { applyProjection, FOREIGN_EDIT_MODES, observedDigest, projectionFailure, readProjection, type ProjectionReceipt } from "./apply.ts";
import { hostConfinement } from "./confined.ts";
import { githubProjectionStore, parseProjectMembershipObservation, readProjectMembershipRepository, type ProjectMembershipObservation, type ProjectMembershipTarget } from "./github-store.ts";
import { PROJECTION_SCHEMA, type Projection } from "./model.ts";
import { immutableProjectionJournal, refuse, type PendingProjectionOperation, type ProjectionJournalHead, type ProjectionJournalObservation, type ProjectionJournalReference, type ProjectionOperationInput, type ProjectionOperationJournal, type ProjectionOperationScope } from "./operation-journal.ts";
import { computeProjection, projectionInput } from "./projection.ts";
import type { ProjectionStore } from "./store.ts";

const text = z.string().min(1).refine((value) => value.trim() === value && !/[\u0000-\u001f\u007f]/u.test(value));
const requestSchema = z.strictObject({
  source: z.string().regex(GIT_OBJECT_NAME), projectId: text, keys: z.array(text).min(1),
  policy: z.strictObject({ allowance: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER), foreignEdit: z.enum(FOREIGN_EDIT_MODES) }),
});
export type ProjectMembershipRequest = Readonly<z.infer<typeof requestSchema>>;
export type ProjectMembershipSourceTarget = ProjectionOperationInput["sourceTarget"];
export type ProjectMembershipPlan = Readonly<{
  sourceTarget: ProjectMembershipSourceTarget;
  request: ProjectMembershipRequest;
  configurationSha256: string;
  fullProjectionDigest: string;
  projection: Projection;
  desiredDigest: string;
  observedBeforeDigest: string;
  target: ProjectMembershipTarget;
  scope: ProjectionOperationScope;
  previous: ProjectionJournalReference | null;
}>;
export type ProjectMembershipResult = Readonly<{
  mode: "apply" | "read-only-settlement";
  receipt: ProjectionReceipt | null;
  history: ProjectionJournalHead | null;
  intent: PendingProjectionOperation | null;
  /** Sanitized observations retained in RAM BEFORE any journal write. */
  observations: readonly ProjectMembershipObservation[];
  /** Original immutable evidence remains visible on resume/settlement. */
  priorObservations: readonly ProjectionJournalObservation[];
  unpersistedObservations: readonly ProjectMembershipObservation[];
  failure: Readonly<{ code: string }> | null;
  journalFailure: Readonly<{ code: string }> | null;
  accounting: Readonly<{
    logicalEnsures: number;
    requestedAddIntents: number;
    returnedAddInvocations: number;
    reusedObservations: number;
    /** addProjectV2ItemById may return a preexisting item, including a race. */
    createdByThisOperation: "unknown";
  }>;
}>;
/** The CLI signs the status alongside the existing membership result payload. */
type MembershipOutcome = ProjectMembershipResult & Readonly<{ status: "pass" | "fail" }>;
/** Normal dependency ports; production construction below binds all of them. */
export type ProjectMembershipPorts = Readonly<{
  registry: RepositoryRegistry;
  lockOptions: AcquireLockOptions;
  configurationSha256: string;
  sourceTarget: ProjectMembershipSourceTarget;
  operatorLabel: string;
  currentSource: () => Promise<string>;
  compute: (source: string, projectId: string) => Readonly<{ projection: Projection; digest: string }>;
  target: (projectId: string) => Promise<ProjectMembershipTarget>;
  store: (target: ProjectMembershipTarget, observe: (event: ProjectMembershipObservation) => Promise<void>, restoreExpectedReturnedItems?: readonly Readonly<{ issueKey: string; itemId: string }>[]) => ProjectionStore;
  journal: ProjectionOperationJournal;
  acquire?: (root: string, resource: string, options: AcquireLockOptions) => Promise<ResourceLockHandle>;
}>;
function codeOf(error: unknown): string { return error instanceof HarnessError ? error.code : "projection_membership_command_failed"; }
export function parseProjectMembershipRequest(value: unknown): ProjectMembershipRequest {
  const request = requestSchema.parse(value);
  if (new Set(request.keys).size !== request.keys.length) refuse("projection_membership_duplicate_key", "Select each source item once.");
  return deepFreeze({ ...request, keys: [...request.keys].sort() });
}
/** Selection is an operation boundary: never pass the unrelated issue D to apply. */
function selectProjectMembership(projection: Projection, projectId: string, keys: readonly string[]): Projection {
  const selected = new Set(keys);
  const objects = projection.objects.filter((object) => object.class === "project-item" && selected.has(object.key));
  if (objects.length !== selected.size || objects.some((object) => object.adopt === undefined || object.fields.projectId !== projectId || object.fields.issueKey !== object.key)) {
    refuse("projection_membership_source_unadopted", "Every selected item must name its existing adopted issue at the source commit and target this Project.");
  }
  return deepFreeze({ schema: PROJECTION_SCHEMA, source: projection.source, ledger: projection.ledger, objects });
}
const same = (left: unknown, right: unknown): boolean => canonicalHash(left) === canonicalHash(right);
/** A known physical return binds observation of that SAME unfinished intent.
 * Completed attempts remain audit history; they do not replace the existing
 * logical-membership baseline/foreign-edit policy of a separately requested run. */
function pendingExpectedReturns(projection: Projection, observations: readonly ProjectionJournalObservation[]): readonly Readonly<{ issueKey: string; itemId: string }>[] {
  const selected = new Set(projection.objects.map((object) => object.key));
  const pairs = new Map<string, Readonly<{ issueKey: string; itemId: string }>>();
  for (const { event } of observations) if (event.phase === "membership-write-returned" || event.phase === "membership-reused") {
    if (!selected.has(event.issueKey)) continue;
    const pair = { issueKey: event.issueKey, itemId: event.phase === "membership-write-returned" ? event.returnedItemId : event.observedItemId };
    pairs.set(canonicalHash(pair), pair);
  }
  return deepFreeze([...pairs.values()].sort((left, right) => compareUtf8Bytes(left.issueKey, right.issueKey) || compareUtf8Bytes(left.itemId, right.itemId)));
}
function scopeOf(target: ProjectMembershipTarget): ProjectionOperationScope {
  return deepFreeze({ repositoryId: target.repositoryId, repositoryNodeId: target.repositoryNodeId, organizationId: target.organizationId, projectId: target.id, classes: ["project-item"] as const });
}
export function projectMembershipCommands(ports: ProjectMembershipPorts): Readonly<{
  plan: (request: ProjectMembershipRequest) => Promise<ProjectMembershipPlan>;
  apply: (plan: ProjectMembershipPlan) => Promise<MembershipOutcome>;
  settle: (scope: ProjectionOperationScope) => Promise<MembershipOutcome>;
  inspect: (projectId: string) => Promise<Readonly<{ scope: ProjectionOperationScope; head: ProjectionJournalHead | null; pending: readonly PendingProjectionOperation[]; pendingObservations: readonly Readonly<{ intent: PendingProjectionOperation["reference"]; observations: readonly ProjectionJournalObservation[] }>[] }>>;
}> {
  sha256HexSchema.parse(ports.configurationSha256);
  const assertSource = async (source: string): Promise<void> => {
    if (await ports.currentSource() !== source) refuse("projection_membership_source_changed", "The configured authoritative source has changed; make a current plan.");
  };
  const lock = (scope: ProjectionOperationScope) => (ports.acquire ?? acquireLock)(ports.registry.root, `project-membership-${canonicalHash(scope)}`, {
    ...ports.lockOptions, lockDirectory: repositoryRegistryArea(ports.registry, "locks"),
  });
  const prepare = async (supplied: ProjectMembershipRequest): Promise<ProjectMembershipPlan> => {
    const request = parseProjectMembershipRequest(supplied);
    await assertSource(request.source);
    const target = await ports.target(request.projectId);
    if (target.id !== request.projectId) refuse("projection_membership_target_changed", "Native target discovery returned another Project.");
    const full = ports.compute(request.source, request.projectId);
    const projection = selectProjectMembership(full.projection, request.projectId, request.keys);
    const scope = scopeOf(target);
    const previous = ports.journal.head(scope);
    const store = ports.store(target, async () => {});
    const { live } = await readProjection(projection, store, previous?.baseline ?? null);
    await assertSource(request.source);
    return deepFreeze({ request, sourceTarget: ports.sourceTarget, configurationSha256: ports.configurationSha256, fullProjectionDigest: full.digest, projection,
      desiredDigest: canonicalHash(projection), observedBeforeDigest: observedDigest(projection, live), target, scope, previous: previous?.reference ?? null });
  };
  const execute = async (plan: ProjectMembershipPlan | null, scope: ProjectionOperationScope): Promise<MembershipOutcome> => {
    const held = await lock(scope);
    const observations: ProjectMembershipObservation[] = [];
    const unpersisted: ProjectMembershipObservation[] = [];
    let intent: PendingProjectionOperation | null = null;
    let receipt: ProjectionReceipt | null = null;
    let history: ProjectionJournalHead | null = null;
    let failure: ProjectMembershipResult["failure"] = null;
    let journalFailure: ProjectMembershipResult["journalFailure"] = null;
    let priorObservations: readonly ProjectionJournalObservation[] = [];
    const result = (): ProjectMembershipResult => ({ mode: plan === null ? "read-only-settlement" : "apply", receipt, history, intent, observations, priorObservations, unpersistedObservations: unpersisted, failure, journalFailure,
      accounting: { logicalEnsures: receipt?.writes.length ?? 0,
        requestedAddIntents: observations.filter((event) => event.phase === "membership-write-requested").length,
        returnedAddInvocations: observations.filter((event) => event.phase === "membership-write-returned").length,
        reusedObservations: observations.filter((event) => event.phase === "membership-reused").length,
        createdByThisOperation: "unknown" } });
    try {
      const prior = ports.journal.head(scope);
      const pending = ports.journal.pending(scope);
      if (pending.length > 1) refuse("projection_operation_pending", "More than one incomplete immutable intent needs inspection.");
      if (plan !== null) {
        const fresh = await prepare(plan.request);
        if (pending.length > 0) refuse("projection_operation_pending", "Observe the existing immutable intent read-only before starting another operation.");
        if (!same(fresh, plan)) refuse("projection_membership_plan_changed", "The membership plan is stale or differs from its native source/premises.");
        intent = ports.journal.begin({ scope, sourceTarget: fresh.sourceTarget, projection: fresh.projection, observedBeforeDigest: fresh.observedBeforeDigest,
          configurationSha256: fresh.configurationSha256, previous: fresh.previous, policy: fresh.request.policy,
          operator: { label: ports.operatorLabel, assurance: "credential-label-only" } });
      } else {
        if (pending.length !== 1) refuse("projection_operation_not_pending", "Read-only settlement requires one actual pending intent.");
        intent = pending[0]!;
        // Re-read the current configured premise; this observation does not pretend the old S is current.
        await ports.currentSource();
      }
      priorObservations = ports.journal.observations(intent.reference);
      const target = await ports.target(scope.projectId);
      if (!same(scopeOf(target), scope)) refuse("projection_membership_target_changed", "The repository or Project native identity changed.");
      const observe = async (supplied: ProjectMembershipObservation): Promise<void> => {
        const event = parseProjectMembershipObservation(supplied);
        observations.push(event);
        try { ports.journal.observe(intent!.reference, event); }
        catch (error) { unpersisted.push(event); journalFailure ??= { code: codeOf(error) }; throw error; }
      };
      // Only explicit settlement observes this SAME unfinished native attempt.
      // A fresh operation uses current logical membership and genuine baseline;
      // old physical IDs remain in journal evidence, never a permanent override.
      const projection = intent.intent.projection;
      const store = ports.store(target, observe, plan === null ? pendingExpectedReturns(projection, priorObservations) : []);
      const guardedStore: ProjectionStore = {
        read: store.read,
        write: async (write) => {
          if (plan === null) refuse("projection_membership_read_only", "An old pending intent is being observed without a mutation.");
          await assertSource(projection.source);
          await store.write(write);
        },
      };
      receipt = await applyProjection(projection, guardedStore, { ...intent.intent.policy, previous: prior?.baseline ?? null });
      // Preserve the genuine attempt receipt independently of the host's later
      // source predicate. This retains the actually observed deletion baseline.
      // Unpersisted native evidence keeps the intent pending. A genuine failed
      // readonly receipt may close an observed attempt; its unverified fields and
      // original native evidence remain actual head facts for the next fresh plan.
      const refused = projectionFailure(receipt);
      if (refused !== null) failure = { code: refused.code };
      if (unpersisted.length === 0) {
        try { history = ports.journal.finish({ intent: intent.reference, receipt, completion: plan === null ? "observed-read-only" : "apply-attempt-completed" }); }
        catch (error) { journalFailure ??= { code: codeOf(error) }; failure ??= journalFailure; }
      }
      // Persistence failure must not skip the independent after-effect premise check.
      if (plan !== null) await assertSource(projection.source);
      else await ports.currentSource();
    } catch (error) {
      failure = { code: codeOf(error) };
      // An initial native read may refuse before the shared apply owner can
      // produce any receipt. Record that real read-only ending without inventing
      // observed values, a digest or successful verification.
      if (plan === null && intent !== null && receipt === null && unpersisted.length === 0) {
        try { history = ports.journal.finishFailure({ intent: intent.reference, failure }); }
        catch (persistenceError) { journalFailure = { code: codeOf(persistenceError) }; }
      }
      return deepFreeze<MembershipOutcome>({ ...result(), status: "fail" });
    }
    finally { held.release(); }
    return deepFreeze<MembershipOutcome>({ ...result(), status: failure === null ? "pass" : "fail" });
  };
  return Object.freeze({ plan: prepare, apply: (plan) => execute(plan, plan.scope), settle: (scope) => execute(null, scope),
    inspect: async (projectId) => {
      const scope = scopeOf(await ports.target(text.parse(projectId)));
      const head = ports.journal.head(scope);
      const pending = ports.journal.pending(scope);
      const pendingObservations = pending.map((operation) => ({ intent: operation.reference, observations: ports.journal.observations(operation.reference) }));
      return deepFreeze({ scope, head, pending, pendingObservations });
    },
  });
}

/** Actual normal CLI factory: same canonical config, credential/client, native git
 * reader, confined projector, registry, immutable journal and resource lock owners.
 * --id and --target are explicit operation data. Project title/org and admitted
 * trunks come from canonical config; the existing upstream owner resolves target.
 */
export function configuredProjectMembership(root: string, credential: ForgeCredential, localTargetBranch: string): ReturnType<typeof projectMembershipCommands> {
  const snapshot = loadPinnedConfigSnapshot();
  const settings = snapshot.document.forge;
  if (settings === undefined) refuse("forge_not_configured", "Membership requires the canonical forge settings.");
  const sourceRoot = trackedTop(root);
  const repository = nativeObjectRepository(configuredGitRepository(snapshot.document, sourceRoot));
  const git = configuredWorktreeGitPort(snapshot.document);
  const registry = resolveRepositoryRegistry(git, sourceRoot, repository.timeoutMs);
  const client = configuredForgeClient(credential);
  const identity = repositoryIdentity(settings);
  const confinement = hostConfinement(snapshot.repositoryRoot);
  const resolveSourceTarget = (): ProjectMembershipSourceTarget => {
    const target = resolveForgeTarget(repository, text.parse(localTargetBranch));
    const named = forgeRepositoryOfRemote(target.remoteUrl, settings.webUrl);
    if (named === null || named.owner.toLowerCase() !== identity.owner.toLowerCase() || named.name.toLowerCase() !== identity.name.toLowerCase()) {
      refuse("projection_membership_source_repository_changed", "The explicit target's upstream is not the configured forge repository.");
    }
    if (snapshot.document.workspaceIsolation?.landTargets.includes(target.trunk) !== true) {
      refuse("projection_membership_source_not_admitted", "The explicit source target is not one of the configured normal landing trunks.");
    }
    return deepFreeze({ localBranch: localTargetBranch, trunk: target.trunk, repository: identity.fullName, remoteUrlSha256: sha256(target.remoteUrl) });
  };
  const sourceTarget = resolveSourceTarget();
  const configurationSha256 = canonicalHash({ canonical: snapshot.canonicalHash, source: snapshot.sourceHash });
  const currentSource = async (): Promise<string> => {
    const current = loadPinnedConfigSnapshot();
    if (current.canonicalHash !== snapshot.canonicalHash || current.sourceHash !== snapshot.sourceHash) refuse("projection_membership_configuration_changed", "Canonical configuration changed; construct a current operation.");
    if (!same(resolveSourceTarget(), sourceTarget)) refuse("projection_membership_source_target_changed", "The explicit target's upstream binding changed.");
    const tip = await branchTip(client, identity.fullName, sourceTarget.trunk);
    if (tip === null || !GIT_OBJECT_NAME.test(tip.commit)) refuse("projection_membership_source_missing", "The configured authoritative branch has no native commit.");
    return tip.commit;
  };
  return projectMembershipCommands({ registry, configurationSha256, sourceTarget, operatorLabel: credential.principal,
    lockOptions: configuredLockOptions(snapshot.document, "project-membership"), currentSource,
    compute: (source, projectId) => computeProjection({ ...projectionInput(repository, source, null, identity.webUrl), projectTarget: { id: projectId } }, confinement),
    target: async (id) => {
      const native = await readProjectMembershipRepository(client, identity.fullName);
      return deepFreeze({ id, title: settings.project.title, repositoryId: native.id, repositoryNodeId: native.nodeId, organizationId: native.organizationId });
    },
    store: (target, observe, restoreExpectedReturnedItems = []) => githubProjectionStore(client, { repository: identity.fullName, maxPages: settings.request.maxPages, project: { ...target, observe, restoreExpectedReturnedItems } }),
    journal: immutableProjectionJournal(registry),
  });
}
