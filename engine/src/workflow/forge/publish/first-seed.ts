import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { atomicWriteFile } from "../../../filesystem/atomic-write.ts";
import { readDurableFile, withDurableDirectory } from "../../../filesystem/durable-filesystem.ts";
import { resolveLocation } from "../../../filesystem/path-identity.ts";
import { createOwnedTemporaryDirectory, ensurePrivateStateDirectory, removeOwnedTemporaryDirectory } from "../../../filesystem/private-state.ts";
import { type GitRepository, gitOutput, nativeObjectRepository, resolveRevision } from "../../../git/tree-reader.ts";
import { createPerOperationPinnedWorktreeGitExec, createWorktreeGitPort } from "../../../git/worktree-port.ts";
import { DEFAULT_GIT_RUNTIME_MAXIMUM_BYTES } from "../../workflow-config.ts";
import { GIT_OBJECT_NAME } from "../../../git/git-port.ts";
import { INPUT_ERROR_CODE, InputError } from "../../../kernel/errors.ts";

/** The reviewed source tag object and the commit recorded in the historical release. */
export type SeedTag = Readonly<{ name: string; object: string; commit: string }>;
export type ProductSeed = Readonly<{ tip: string; tags: readonly SeedTag[] }>;

function requireSeed(condition: unknown, message: string): asserts condition {
  if (!condition) throw new InputError(message, INPUT_ERROR_CODE);
}

/** No implicit tag following, inherited credential helpers, URL rewrites or repository templates. */
const gitEnvironment = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
};

function readRef(repository: GitRepository, ref: string): string | null {
  return resolveRevision(repository, ref, "object");
}

function requireDirectRef(repository: GitRepository, ref: string): void {
  const symbolic = gitOutput(repository, ["symbolic-ref", "--quiet", ref], { allowed: [0, 1, 128], environment: gitEnvironment });
  requireSeed(symbolic.status !== 0, "A seed destination must be a direct ref.");
}

function seedDestinations(expected: ProductSeed): Map<string, string> {
  const refs = new Map([["refs/heads/product", expected.tip]]);
  for (const tag of expected.tags) {
    const ref = `refs/tags/${tag.name}`;
    requireSeed(!refs.has(ref), "Repeated release tag.");
    refs.set(ref, tag.object);
  }
  return refs;
}

/** Create all destination refs together. Callers supply a private bare repository containing the original objects. */
export function createFirstSeedRefs(repository: GitRepository, expected: ProductSeed): "created" | "already-present" {
  const local = nativeObjectRepository(repository);
  const git = (argv: string[]) => gitOutput(local, argv, { environment: gitEnvironment }).stdout.toString("utf8").trim();
  requireSeed(git(["rev-parse", "--is-bare-repository"]) === "true", "A first seed requires a bare destination.");
  requireSeed(GIT_OBJECT_NAME.test(expected.tip) && resolveRevision(local, expected.tip) === expected.tip, "The reviewed product tip must be a native commit.");
  requireSeed(expected.tags.length > 0, "At least one historical release tag is required.");
  const refs = seedDestinations(expected);
  const firstParents = new Set(git(["rev-list", "--first-parent", expected.tip]).split("\n"));
  for (const tag of expected.tags) {
    requireSeed(GIT_OBJECT_NAME.test(tag.object) && GIT_OBJECT_NAME.test(tag.commit), "A release must bind its tag and commit object IDs.");
    const ref = `refs/tags/${tag.name}`;
    git(["check-ref-format", ref]);
    requireSeed(git(["cat-file", "-t", tag.object]) === "tag", "A historical release must retain its annotated tag.");
    // Check the embedded name and direct target as well as the peeled result.
    const headers = git(["cat-file", "tag", tag.object]).split("\n\n", 1)[0]!.split("\n");
    requireSeed(headers[0] === `object ${tag.commit}` && headers[1] === "type commit" && headers[2] === `tag ${tag.name}`, "The annotated release object does not match its declared name or commit.");
    requireSeed(firstParents.has(tag.commit), "The historical release is outside the product first-parent history.");
  }
  const before = [...refs].map(([ref, expectedOid]) => {
    requireDirectRef(local, ref);
    return { actual: readRef(local, ref), expectedOid };
  });
  if (before.every(({ actual, expectedOid }) => actual === expectedOid)) return "already-present";
  requireSeed(before.every(({ actual }) => actual === null), "Some destination refs already exist with a different or incomplete seed.");
  // Native 'create' compares with absence under the ref lock, including races after the read above.
  const commands = ["start", ...[...refs].map(([ref, oid]) => `create ${ref} ${oid}`), "prepare", "commit", ""];
  gitOutput(local, ["update-ref", "--no-deref", "--stdin"], { input: Buffer.from(commands.join("\n")), environment: gitEnvironment });
  for (const [ref, oid] of refs) requireSeed(readRef(local, ref) === oid, "The installed seed ref differs from the original object.");
  return "created";
}

/** Fetch only into this job's newly initialized bare object store. Never run a source checkout, push a ref, or copy a release record. */
function prepareFirstSeed(empty: GitRepository, source: string, sourceBranch: string, expected: ProductSeed, fetchTimeoutMs: number) {
  requireSeed(source.startsWith("/") || /^https:\/\/[A-Za-z0-9.-]+\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\.git$/u.test(source), "Expected a native local source path or public repository URL.");
  const git = (argv: string[]) => gitOutput(empty, argv, { environment: gitEnvironment }).stdout.toString("utf8").trim();
  git(["check-ref-format", `refs/heads/${sourceBranch}`]);
  git(["init", "--bare", "--template=", "."]);
  const protocol = source.startsWith("/") ? "file" : "https";
  gitOutput({ ...empty, timeoutMs: fetchTimeoutMs }, ["-c", "protocol.allow=never", "-c", `protocol.${protocol}.allow=always`, "-c", "http.followRedirects=false", "fetch", "--no-tags", "--no-write-fetch-head", "--no-recurse-submodules", source, `refs/heads/${sourceBranch}:refs/seed-input/head`, "refs/tags/*:refs/seed-input/tags/*"], { environment: gitEnvironment });
  requireSeed(readRef(empty, "refs/seed-input/head") === expected.tip, "The source branch moved away from the reviewed product tip.");
  const tags = git(["for-each-ref", "--format=%(refname)", "refs/seed-input/tags"]);
  requireSeed(tags.split("\n").filter(Boolean).length === expected.tags.length, "The historical tag inventory changed.");
  for (const tag of expected.tags) {
    requireSeed(readRef(empty, `refs/seed-input/tags/${tag.name}`) === tag.object, "The source tag moved away from the reviewed object.");
  }
  git(["fsck", "--strict", "--no-reflogs"]);
  const status = createFirstSeedRefs(empty, expected);
  return { status, product: expected.tip, tree: resolveRevision(empty, expected.tip, "tree"), tags: expected.tags };
}

const acceptedOfferName = "accepted-offer";

function installOfferGuard(root: string, refs: ReadonlyMap<string, string>): void {
  const hooks = ensurePrivateStateDirectory(join(root, "hooks"));
  const accepted = join(root, acceptedOfferName);
  // Git supplies one row per offered update on this connection. It omits up-to-date
  // refs. Requiring the complete set also refuses identical, mixed and partial offers.
  const rows = [...refs].map(([ref, oid]) => `${oid} ${oid} ${ref} ${"0".repeat(40)}`).sort();
  const guard = [
    `#!${process.execPath}`,
    'const fs = require("node:fs");',
    'const input = fs.readFileSync(0, "utf8");',
    'if (!input.endsWith("\\n")) process.exit(1);',
    `const expected = ${JSON.stringify(rows)};`,
    'const rows = input.slice(0, -1).split("\\n").sort();',
    'if (rows.length !== expected.length || rows.some((row, i) => row !== expected[i])) process.exit(1);',
    `fs.writeFileSync(${JSON.stringify(accepted)}, "accepted", { flag: "wx", mode: 0o600 });`,
    "",
  ];
  const written = atomicWriteFile(join(hooks, "pre-push"), guard.join("\n"), { requiredMode: 0o700 });
  requireSeed(written.success, "The private sender could not install its create-only offer guard.");
}

/**
 * Exercise the native create-only offer. The sender is always newly owned. The caller supplies
 * a trusted local bare receiver. The workflow creates its own receiver and accepts no target URL.
 */
function transferFirstSeedToFile(receiver: GitRepository, temporaryRoot: string, source: string, sourceBranch: string, expected: ProductSeed, fetchTimeoutMs: number, pushTimeoutMs: number, selection: "full" | "product-branch") {
  const destination = resolveLocation(receiver.root, "local bare receiver");
  const local = nativeObjectRepository({ ...receiver, root: destination });
  const git = (args: string[]) => gitOutput(local, args, { environment: gitEnvironment }).stdout.toString("utf8").trim();
  requireSeed(git(["rev-parse", "--is-bare-repository"]) === "true" && resolveLocation(git(["rev-parse", "--absolute-git-dir"])) === destination, "The destination must be the root of a local bare repository.");

  const root = createOwnedTemporaryDirectory(temporaryRoot, "product-first-seed-sender-");
  try {
    const sender = { ...receiver, root };
    const result = prepareFirstSeed(sender, source, sourceBranch, expected, fetchTimeoutMs);
    const refs = selection === "full" ? seedDestinations(expected) : new Map([["refs/heads/product", expected.tip]]);
    for (const ref of refs.keys()) requireDirectRef(local, ref);
    installOfferGuard(root, refs);
    // Keep the remote configuration and hook on the private sender. The underlying Git
    // port retains atomic receive-pack semantics, including races after the advertisement.
    gitOutput(sender, ["remote", "add", "seed", pathToFileURL(destination).href], { environment: gitEnvironment });
    const pinned = createPerOperationPinnedWorktreeGitExec(sender.executable, DEFAULT_GIT_RUNTIME_MAXIMUM_BYTES);
    const port = createWorktreeGitPort({ exec: request => pinned({
      ...request, network: false,
      args: ["-c", "protocol.allow=never", "-c", "protocol.file.allow=always", ...request.args],
    }) });
    const refspecs = [...refs].map(([ref, oid]) => `${oid}:${ref}`);
    const pushed = port.pushAtomic(root, "seed", refspecs, pushTimeoutMs);
    requireSeed(pushed.status === 0, "The atomic first-seed offer was refused.");
    const accepted = withDurableDirectory({ absoluteRoot: root, relativeSegments: [], create: false }, directory => readDurableFile(directory, acceptedOfferName));
    requireSeed(accepted.disposition === "present" && accepted.bytes.toString("utf8") === "accepted", "Git did not confirm the create-only advertisement.");
    requireSeed(pushed.refs.length === refs.size && pushed.refs.every(row => row.flag === "*" && refs.get(row.destination) === row.source), "Git did not report the creation of every reviewed seed ref.");
    for (const [ref, oid] of refs) {
      requireDirectRef(local, ref);
      requireSeed(readRef(local, ref) === oid, "The transferred seed ref differs from the reviewed object.");
    }
    if (selection === "full") {
      for (const tag of expected.tags) requireSeed(resolveRevision(local, `refs/tags/${tag.name}`) === tag.commit, "The transferred release tag peels to a different commit.");
    }
    git(["fsck", "--strict", "--no-reflogs"]);
    return result;
  } finally {
    removeOwnedTemporaryDirectory(root);
  }
}

/** Transfer the product branch and all reviewed annotated historical tags. */
export function rehearseFirstSeedToFile(receiver: GitRepository, temporaryRoot: string, source: string, sourceBranch: string, expected: ProductSeed, fetchTimeoutMs: number, pushTimeoutMs: number) {
  return transferFirstSeedToFile(receiver, temporaryRoot, source, sourceBranch, expected, fetchTimeoutMs, pushTimeoutMs, "full");
}

/** Verify the full historical source, then offer only the product branch to a private file receiver. */
export function rehearseProductBranchToFile(receiver: GitRepository, temporaryRoot: string, source: string, sourceBranch: string, expected: ProductSeed, fetchTimeoutMs: number, pushTimeoutMs: number) {
  const verified = transferFirstSeedToFile(receiver, temporaryRoot, source, sourceBranch, expected, fetchTimeoutMs, pushTimeoutMs, "product-branch");
  return {
    createdRef: "refs/heads/product",
    product: verified.product,
    tree: verified.tree,
    verifiedSourceTags: verified.tags,
  };
}

/** Rehearse both ends of the file transfer in fresh job-owned bare repositories. */
export function rehearseFirstSeed(git: GitRepository, temporaryRoot: string, source: string, sourceBranch: string, expected: ProductSeed, fetchTimeoutMs: number, pushTimeoutMs = fetchTimeoutMs) {
  const root = createOwnedTemporaryDirectory(temporaryRoot, "product-first-seed-receiver-");
  try {
    const receiver = { ...git, root };
    gitOutput(receiver, ["init", "--bare", "--template=", "."], { environment: gitEnvironment });
    return rehearseFirstSeedToFile(receiver, temporaryRoot, source, sourceBranch, expected, fetchTimeoutMs, pushTimeoutMs);
  } finally {
    removeOwnedTemporaryDirectory(root);
  }
}
