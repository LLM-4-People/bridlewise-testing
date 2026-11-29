import assert from "node:assert/strict";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { canonicalHash } from "../../src/kernel/integrity.ts";
import { configuredRuntimeAdmission, withAdmittedNodeRuntime } from "../../src/runtime/admitted-node-runtime.ts";
import { repositoryRegistry } from "../../src/workflow/repository-registry.ts";
import { memoryCredential } from "../../src/workflow/forge/credentials.ts";
import { runForgeCli } from "../../src/workflow/forge/cli.ts";
import { FORGE_APPS } from "../../src/workflow/forge/app-registry.ts";
import { storeAppKey } from "../../src/workflow/forge/app-keys.ts";
import { githubClient } from "../../src/workflow/forge/github.ts";
import { runForgeObservationOnce, type ForgeObservationCommand } from "../../src/workflow/forge/observation-cli.ts";
import { inspectObservationState, readObservationPayload } from "../../src/workflow/forge/observation-state.ts";
import { observationScopeHash } from "../../src/workflow/forge/observation.ts";
import { fakeGithub } from "./fake-github.ts";
import { SETTINGS } from "./forge-settings.ts";
import { temporaryKeyHome } from "./forge-key-home.ts";
import { createTempDir } from "../support/temp-dir.ts";

const ROOTS = new Set<string>();
test.after(() => { for (const root of ROOTS) rmSync(root, { recursive: true, force: true }); });

function fixture() {
  const root = createTempDir("forge-observation-cli-");
  ROOTS.add(root);
  mkdirSync(join(root, ".git"), { mode: 0o700 });
  const fake = fakeGithub();
  const client = githubClient(fake.endpoint(), memoryCredential("fixture:observation-read", fake.userToken("observer")));
  const repository = { owner: "fixture-owner", name: "fixture-repo" };
  const path = `/repos/${repository.owner}/${repository.name}`;
  fake.objects.set(path, { default_branch: "stable", private: false, description: "not approved observation metadata" });
  fake.objects.set(`${path}/branches/stable`, { commit: { sha: "a".repeat(40), commit: { committer: { date: "2026-11-29T00:00:00Z" } } } });
  let time = Date.parse("2026-11-29T01:00:00.000Z");
  // Controlled provenance in this fixture do not qualify a real
  // installation token, maintained source or production configuration.
  const input: ForgeObservationCommand = {
    client, repository, registry: repositoryRegistry(join(root, ".git")), maxPages: 2,
    now: () => new Date(time++),
    scope: { endpoint: client.endpoint.apiUrl, repository: `${repository.owner}/${repository.name}`, branch: "stable", principal: client.principal,
      permissions: { contents: "read", metadata: "read" }, configurationHash: canonicalHash("fixture configuration"), sourceHash: canonicalHash("fixture source") },
  };
  return { root, fake, path, input };
}

test("one on-demand composition reads the configured default branch after durable start and explicitly retains unsupported surfaces", async () =>
  withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
    const { fake, path, input } = fixture();
    fake.route("GET", new RegExp(`^${path}$`, "u"), () => {
      const state = inspectObservationState(input.registry, observationScopeHash(input.scope));
      assert.ok(state !== null);
      assert.equal(state.startPublished, true, "outbound read preceded immutable start publication");
      assert.equal(state.completion, null, "outbound read preceded durable current attempt");
      return undefined;
    });
    const answer = await runForgeObservationOnce(input);
    assert.equal(answer.result.status, "fail", "unsupported surfaces cannot grant complete observation");
    const state = inspectObservationState(input.registry, observationScopeHash(input.scope));
    assert.ok(state?.completion !== null && state?.completion !== undefined);
    const completion = state.completion;
    assert.equal(completion.surfaces.defaultBranch.status, "complete");
    for (const surface of ["pullRequests", "issues", "mergeQueue", "pages"] as const) {
      assert.equal(completion.surfaces[surface].status, "unknown", surface);
      assert.equal(completion.surfaces[surface].problem?.reason, "not-observed", surface);
    }
    assert.deepEqual(readObservationPayload(input.registry, completion.scopeHash, completion.surfaces.defaultBranch.payload!),
      { branch: "stable", commit: "a".repeat(40), committedAt: "2026-11-29T00:00:00Z" });
    assert.deepEqual(fake.requests.map((request) => [request.method, request.path]), [["GET", path], ["GET", `${path}/branches/stable`]]);
  }));

test("a later native refusal preserves the previous branch success without treating it as the new result", async () =>
  withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
    const { fake, path, input } = fixture();
    await runForgeObservationOnce(input);
    const previous = inspectObservationState(input.registry, observationScopeHash(input.scope))!.completion!;
    fake.refuseNext({ method: "GET", path: new RegExp(`^${path}$`, "u") }, { status: 403, message: "raw fixture refusal must not enter retained metadata" });
    const answer = await runForgeObservationOnce(input);
    assert.equal(answer.result.status, "fail");
    const current = inspectObservationState(input.registry, observationScopeHash(input.scope))!.completion!;
    assert.notEqual(current.attemptId, previous.attemptId);
    assert.equal(current.surfaces.defaultBranch.status, "unavailable");
    assert.deepEqual(current.lastGood.defaultBranch, previous.lastGood.defaultBranch);
    assert.equal(JSON.stringify(current).includes("raw fixture refusal"), false);
    assert.ok(fake.requests.every((request) => request.method === "GET"));
  }));

for (const scenario of [
  { name: "undefined", repository: {} },
  { name: "another-branch", repository: { default_branch: "another-branch" } },
  { name: "1", repository: { default_branch: 1 } },
] as const) {
  test(`missing, changed or malformed default branch remains incomplete: ${scenario.name}`, async () =>
    withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
      const { fake, path, input } = fixture();
      fake.objects.set(path, scenario.repository);
      const answer = await runForgeObservationOnce(input);
      assert.equal(answer.result.status, "fail");
      const current = inspectObservationState(input.registry, observationScopeHash(input.scope))!.completion!;
      assert.notEqual(current.surfaces.defaultBranch.status, "complete");
      assert.equal(current.lastGood.defaultBranch, undefined);
      assert.equal(fake.requests.length, 1, "an invalid branch must not dispatch a tip read");
    }));
}

for (const scenario of [
  { name: "null", committedAt: null },
  { name: "malformed fixture timestamp", committedAt: "malformed fixture timestamp" },
] as const) {
  test(`approved branch metadata preserves null and refuses malformed timestamps: ${scenario.name}`, async () =>
    withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
      const { fake, path, input } = fixture();
      const committedAt = scenario.committedAt;
      fake.objects.set(`${path}/branches/stable`, { commit: { sha: "a".repeat(40), commit: { committer: { date: committedAt } } } });
      await runForgeObservationOnce(input);
      const current = inspectObservationState(input.registry, observationScopeHash(input.scope))!.completion!;
      if (committedAt === null) {
        assert.equal(current.surfaces.defaultBranch.status, "complete");
        assert.equal((readObservationPayload(input.registry, current.scopeHash, current.surfaces.defaultBranch.payload!) as { committedAt: unknown }).committedAt, null);
      } else {
        assert.equal(current.surfaces.defaultBranch.status, "failed");
        assert.equal(current.surfaces.defaultBranch.problem?.code, "github_response_invalid");
        assert.equal(current.lastGood.defaultBranch, undefined);
      }
    }));
}

test("a mismatched principal refuses before any state or outbound request", async () =>
  withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
    const { fake, input } = fixture();
    await assert.rejects(runForgeObservationOnce({ ...input, scope: { ...input.scope, principal: "another principal" } }), { code: "forge_request_invalid" });
    assert.equal(fake.requests.length, 0);
    assert.equal(inspectObservationState(input.registry, observationScopeHash(input.scope)), null);
  }));


test("native CLI observe --once uses the existing App custody and narrowed configured client for exactly one durable attempt", async () =>
  withAdmittedNodeRuntime(configuredRuntimeAdmission(), async () => {
    const { root, fake, path, input } = fixture();
    const settings = { ...SETTINGS, organization: input.repository.owner,
      repositories: SETTINGS.repositories.map((repository) => repository.kind === "trunk" ? { ...repository, name: input.repository.name } : repository) };
    const app = fake.installApp({ slug: FORGE_APPS.agent.name, permissions: FORGE_APPS.agent.permissions, repositories: [input.scope.repository] });
    const keyHome = temporaryKeyHome();
    storeAppKey(keyHome, "agent", { appId: app.appId, slug: app.slug, clientId: app.clientId, pem: app.pem });
    const scope = { ...input.scope, principal: `app:${FORGE_APPS.agent.name}@${input.scope.repository}`,
      configurationHash: canonicalHash({ configuration: input.scope.configurationHash, appClientId: app.clientId }) };
    const scopeHash = observationScopeHash(scope);
    const assertStarted = () => {
      const state = inspectObservationState(input.registry, scopeHash);
      assert.ok(state !== null);
      assert.equal(state.startPublished, true, "credential lookup/mint preceded immutable start publication");
      assert.equal(state.completion, null, "credential lookup/mint preceded durable current attempt");
    };
    fake.route("GET", new RegExp(`^${path}/installation$`, "u"), () => { assertStarted(); return undefined; });
    fake.route("POST", /^\/app\/installations\/\d+\/access_tokens$/u, (request) => {
      assertStarted();
      assert.deepEqual(request.body, { repositories: [input.repository.name], permissions: { contents: "read", metadata: "read" } });
      return undefined;
    });
    // The local provenance seam supplies controlled fixture facts; this test
    // does not qualify the real checkout's clean-source/config admission.
    let configured = 0;
    const wiring = { settings: () => { configured += 1; return settings; }, endpoint: () => fake.endpoint(), keyHome: () => keyHome,
      maintainerCli: () => assert.fail("observe never invokes gh"), appsPage: () => assert.fail("observe never serves the Apps page"),
      observationContext: () => ({ registry: input.registry, branch: input.scope.branch, configurationHash: input.scope.configurationHash, sourceHash: input.scope.sourceHash }) };
    for (const argv of [["observe"], ["observe", "--watch"], ["observe", "--once", "--once"]]) {
      await assert.rejects(runForgeCli(root, argv, () => {}, wiring), { code: "forge_usage" });
    }
    assert.equal(configured, 0, "invalid command must refuse before loading config or credentials");
    assert.equal(fake.requests.length, 0);
    const answer = await runForgeCli(root, ["observe", "--once"], () => {}, wiring);
    assert.equal(answer.result.status, "fail", "four explicitly unobserved surfaces cannot make a complete pass");
    const current = inspectObservationState(input.registry, scopeHash)?.completion;
    assert.ok(current !== undefined && current !== null);
    assert.equal(current.surfaces.defaultBranch.status, "complete");
    assert.deepEqual(current.scope, scope);
    assert.deepEqual(fake.requests.map((request) => [request.method, request.path]), [
      ["GET", `${path}/installation`], ["POST", `/app/installations/${String(app.installationId)}/access_tokens`],
      ["GET", path], ["GET", `${path}/branches/stable`],
    ]);
  }));
