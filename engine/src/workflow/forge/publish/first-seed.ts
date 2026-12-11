import { createOwnedTemporaryDirectory, removeOwnedTemporaryDirectory } from "../../../filesystem/private-state.ts";
import { type GitRepository, gitOutput, nativeObjectRepository, resolveRevision } from "../../../git/tree-reader.ts";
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

/** Create all destination refs together. Callers supply a private bare repository containing the original objects. */
export function createFirstSeedRefs(repository: GitRepository, expected: ProductSeed): "created" | "already-present" {
  const local = nativeObjectRepository(repository);
  const git = (argv: string[]) => gitOutput(local, argv, { environment: gitEnvironment }).stdout.toString("utf8").trim();
  requireSeed(git(["rev-parse", "--is-bare-repository"]) === "true", "A first seed requires a bare destination.");
  requireSeed(GIT_OBJECT_NAME.test(expected.tip) && resolveRevision(local, expected.tip) === expected.tip, "The reviewed product tip must be a native commit.");
  requireSeed(expected.tags.length > 0, "At least one historical release tag is required.");
  const refs = new Map([["refs/heads/product", expected.tip]]);
  const firstParents = new Set(git(["rev-list", "--first-parent", expected.tip]).split("\n"));
  for (const tag of expected.tags) {
    requireSeed(GIT_OBJECT_NAME.test(tag.object) && GIT_OBJECT_NAME.test(tag.commit), "A release must bind its tag and commit object IDs.");
    const ref = `refs/tags/${tag.name}`;
    git(["check-ref-format", ref]);
    requireSeed(!refs.has(ref), "Repeated release tag.");
    requireSeed(git(["cat-file", "-t", tag.object]) === "tag", "A historical release must retain its annotated tag.");
    // Check the embedded name and direct target as well as the peeled result.
    const headers = git(["cat-file", "tag", tag.object]).split("\n\n", 1)[0]!.split("\n");
    requireSeed(headers[0] === `object ${tag.commit}` && headers[1] === "type commit" && headers[2] === `tag ${tag.name}`, "The annotated release object does not match its declared name or commit.");
    requireSeed(firstParents.has(tag.commit), "The historical release is outside the product first-parent history.");
    refs.set(ref, tag.object);
  }
  const before = [...refs].map(([ref, expectedOid]) => {
    const symbolic = gitOutput(local, ["symbolic-ref", "--quiet", ref], { allowed: [0, 1, 128], environment: gitEnvironment });
    requireSeed(symbolic.status !== 0, "A seed destination must be a direct ref.");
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

/** The portable first-publication stage. It writes solely in newly owned storage and releases that storage after readback. */
export function rehearseFirstSeed(git: GitRepository, temporaryRoot: string, source: string, sourceBranch: string, expected: ProductSeed, fetchTimeoutMs: number) {
  const root = createOwnedTemporaryDirectory(temporaryRoot, "product-first-seed-");
  try {
    return prepareFirstSeed({ ...git, root }, source, sourceBranch, expected, fetchTimeoutMs);
  } finally {
    removeOwnedTemporaryDirectory(root);
  }
}
