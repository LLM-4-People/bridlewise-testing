import { tmpdir } from "node:os";
import { z } from "zod";
import { GIT_OBJECT_NAME } from "../../src/git/git-port.ts";
import { configuredGitRepository } from "../../src/git/worktree-port.ts";
import { INPUT_ERROR_CODE, InputError } from "../../src/kernel/errors.ts";
import { loadPinnedConfigSnapshot } from "../../src/kernel/config.ts";
import { bootstrapProcess, isEntryPoint } from "../../src/runtime/cli-debug.ts";
import { configuredForgeClient } from "../../src/workflow/forge/configured-forge.ts";
import { environmentCredential } from "../../src/workflow/forge/credentials.ts";
import { configuredRepositoryIdentity, type RepositoryIdentity } from "../../src/workflow/forge/repository-identity.ts";
import { githubWorkspaceForge } from "../../src/workflow/workspace-forge-github.ts";
import { isForgeError } from "../../src/workflow/forge/codes.ts";
import { repositoryPath } from "../../src/workflow/forge/repository-reads.ts";
import type { ForgeClient } from "../../src/workflow/forge/port.ts";
import { worktreeOperationTimeouts } from "../../src/workflow/workflow-config.ts";
import { rehearseFirstSeed } from "../../src/workflow/forge/publish/first-seed.ts";

const oid = z.string().regex(GIT_OBJECT_NAME);
const seedInput = z.strictObject({
  sourceRepositoryId: z.number().int().positive(),
  destinationRepositoryId: z.number().int().positive(),
  tip: oid,
  tags: z.array(z.strictObject({ name: z.string().min(1), object: oid, commit: oid })).nonempty(),
});

type ReviewInput = z.infer<typeof seedInput>;

export async function inspectFirstSeed(
  input: unknown,
  roles: Pick<RepositoryIdentity, "owner" | "name" | "fullName" | "preview">,
  client: ForgeClient,
  dispatchRepositoryId: string,
  prepare: (url: string, branch: string, seed: ReviewInput) => ReturnType<typeof rehearseFirstSeed>,
) {
  const seed = seedInput.parse(input);
  if (dispatchRepositoryId !== String(seed.destinationRepositoryId)) throw new InputError("The Actions dispatch did not originate in the reviewed destination repository.", INPUT_ERROR_CODE);
  const source = roles.preview;
  if (!source || seed.sourceRepositoryId === seed.destinationRepositoryId) throw new InputError("The first seed needs distinct preview and trunk repositories.", INPUT_ERROR_CODE);
  const readRole = async (path: string, id: number, name: string) => {
    const { data } = await client.rest<{ id: number; full_name: string; default_branch: string; private: boolean }>({ method: "GET", path });
    if (data?.id !== id || data.full_name !== name || data.private !== false || !data.default_branch) throw new InputError("The public repository ID differs from its configured role.", INPUT_ERROR_CODE);
    return data;
  };
  const preview = await readRole(`/repositories/${seed.sourceRepositoryId}`, seed.sourceRepositoryId, source.fullName);
  const trunk = await readRole(`/repositories/${seed.destinationRepositoryId}`, seed.destinationRepositoryId, roles.fullName);
  const result = prepare(`${source.webUrl}.git`, preview.default_branch, seed);
  const trunkReader = githubWorkspaceForge(client, { owner: roles.owner, name: roles.name });
  const defaultHead = await trunkReader.branchHead(trunk.default_branch);
  if (!defaultHead) throw new InputError("The configured destination default branch is unavailable.", INPUT_ERROR_CODE);
  const current = [await trunkReader.branchHead("product")];
  for (const tag of result.tags) {
    const name = tag.name.split("/").map(encodeURIComponent).join("/");
    try {
      const answer = await client.rest<{ ref: string; object: { type: string; sha: string } }>({ method: "GET", path: `${repositoryPath(trunk.full_name)}/git/ref/tags/${name}` });
      if (answer.data?.ref !== `refs/tags/${tag.name}` || answer.data.object.type !== "tag") throw new InputError("Unexpected destination tag type or ref.", INPUT_ERROR_CODE);
      current.push(answer.data.object.sha);
    } catch (error) {
      if (!isForgeError(error, "github_not_found")) throw error;
      current.push(null);
    }
  }
  const expectedRefs = [seed.tip, ...result.tags.map(tag => tag.object)];
  const destinationState = current.every(oid => oid === null) ? "absent" : "identical";
  if (destinationState === "identical" && !current.every((oid, i) => oid === expectedRefs[i])) throw new InputError("The destination contains a partial or different seed.", INPUT_ERROR_CODE);
  const closingSource = await readRole(repositoryPath(preview.full_name), preview.id, preview.full_name);
  const closingTrunk = await readRole(repositoryPath(trunk.full_name), trunk.id, trunk.full_name);
  if (closingSource.default_branch !== preview.default_branch || closingTrunk.default_branch !== trunk.default_branch) throw new InputError("A default branch changed during the seed observation.", INPUT_ERROR_CODE);
  return { refObservation: "sequential", destinationState, destinationDefaultHead: defaultHead, operation: "prepare-first-product-seed", sourceRepositoryId: preview.id, destinationRepositoryId: trunk.id, scope: "private-bare-repository", ...result };
}

if (isEntryPoint(import.meta.url)) {
  bootstrapProcess({ role: "cli" });
  const input = process.argv[2];
  const dispatchId = process.argv[3];
  if (input === undefined || !dispatchId || process.argv.length !== 4) throw new InputError("Pass the reviewed seed JSON and the dispatch repository ID.", INPUT_ERROR_CODE);
  const document = loadPinnedConfigSnapshot().document;
  const repository = configuredGitRepository(document, process.cwd());
  const { fetchMs, pushMs } = worktreeOperationTimeouts(document);
  const client = configuredForgeClient(environmentCredential("product-seed-reader", "GITHUB_TOKEN"));
  const receipt = await inspectFirstSeed(JSON.parse(input), configuredRepositoryIdentity(), client, dispatchId,
    (url, branch, seed) => rehearseFirstSeed(repository, tmpdir(), url, branch, seed, fetchMs, pushMs));
  process.stdout.write(`${JSON.stringify(receipt)}\n`);
}
