/**
 * THE ONE READER of this checkout's `forge` section, and the client a
 * process builds from it: `configuredForgeSection()` answers the section or
 * its absence (the `harness regenerate` arm, which converges a checkout
 * without one by absence), `configuredForge()` the section or
 * `forge_not_configured`, `configuredForgeClient(credential)` the forge
 * port over its endpoint. Every entry point that talks to GitHub (the
 * `harness forge` verbs, the floor scripts) builds its client here.
 */
import { resolve } from "node:path";

import { configuredGitRepository, configuredWorktreeGitPort, parseStatusV2 } from "../../git/worktree-port.ts";
import { gitOutput, nativeObjectRepository, resolveRevision } from "../../git/tree-reader.ts";
import { loadPinnedConfigSnapshot } from "../../kernel/config.ts";
import { canonicalHash, deepFreeze } from "../../kernel/integrity.ts";
import { resolveRepositoryRegistry, type RepositoryRegistry } from "../repository-registry.ts";
import { worktreeOperationTimeouts } from "../workflow-config.ts";
import { ForgeError } from "./codes.ts";
import { forgeEndpoint, type ForgeSettings } from "./forge-config.ts";
import { githubClient } from "./github.ts";
import type { ForgeClient, ForgeCredential } from "./port.ts";

/** The `forge` section of this checkout's configuration, or undefined when it declares none. */
export function configuredForgeSection(): ForgeSettings | undefined {
  return loadPinnedConfigSnapshot().document.forge;
}

/** The `forge` section of this checkout's configuration, or `forge_not_configured`. */
export function configuredForge(): ForgeSettings {
  const section = configuredForgeSection();
  if (section === undefined) throw new ForgeError("forge_not_configured", "bridlewise.config.json declares no `forge` section.", {});
  return section;
}

/** The forge port over the configured endpoint, as `credential`'s principal. */
export function configuredForgeClient(credential: ForgeCredential): ForgeClient {
  return githubClient(forgeEndpoint(configuredForge()), credential);
}

/**
 * Local provenance for one interactive observation, using the existing pinned
 * config, Git and repository registry owners. A clean commit/tree is context;
 * it is not a sealed application image or admission of a recurring deployment.
 */
export function configuredForgeObservationContext(root: string, settings: ForgeSettings): Readonly<{
  registry: RepositoryRegistry; branch: string; configurationHash: string; sourceHash: string;
}> {
  const snapshot = loadPinnedConfigSnapshot();
  if (resolve(root) !== snapshot.repositoryRoot || snapshot.document.forge === undefined || canonicalHash(settings) !== canonicalHash(snapshot.document.forge)) {
    throw new ForgeError("forge_declaration_invalid", "Observation configuration differs from the pinned checkout.", { field: "forge" });
  }
  const branch = snapshot.document.workspaceGit?.defaultBranch;
  if (branch === undefined) {
    throw new ForgeError("forge_not_configured", "The checkout declares no default branch for observation.", { field: "workspaceGit.defaultBranch" });
  }
  const git = configuredWorktreeGitPort(snapshot.document);
  const timeoutMs = worktreeOperationTimeouts(snapshot.document).inspectMs;
  const repository = nativeObjectRepository(configuredGitRepository(snapshot.document, root));
  const commit = resolveRevision(repository, "HEAD");
  if (commit === null) throw new ForgeError("forge_declaration_invalid", "Observation needs committed source context.", { field: "source" });
  const tree = resolveRevision(repository, commit, "tree");
  const changes = parseStatusV2(gitOutput(repository, ["status", "--porcelain=v2", "-z", "--untracked-files=all"]).stdout.toString("utf8"));
  if (tree === null || changes.length !== 0 || resolveRevision(repository, "HEAD") !== commit) {
    throw new ForgeError("forge_declaration_invalid", "Observation needs unchanged clean committed source context.", { field: "source" });
  }
  return deepFreeze({ registry: resolveRepositoryRegistry(git, root, timeoutMs), branch, configurationHash: snapshot.canonicalHash,
    sourceHash: canonicalHash({ commit, tree }) });
}
