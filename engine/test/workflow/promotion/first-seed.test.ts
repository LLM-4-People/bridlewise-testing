import assert from "node:assert/strict";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { gitOutput } from "../../../src/git/tree-reader.ts";
import { createFirstSeedRefs, rehearseFirstSeed, rehearseFirstSeedToFile, rehearseProductBranchToFile } from "../../../src/workflow/forge/publish/first-seed.ts";
import { inspectFirstSeed } from "../../../scripts/tooling/seed-product.ts";
import { githubClient } from "../../../src/workflow/forge/github.ts";
import { memoryCredential } from "../../../src/workflow/forge/credentials.ts";
import { fakeGithub } from "../../forge/fake-github.ts";
import { createTempDir } from "../../support/temp-dir.ts";
import { promotionFixture, SOURCE, TARGET } from "./promotion-fixture.ts";

test("the first seed restores the original product and annotated objects without executing the product checkout", () => {
  const fixture = promotionFixture("first-product-seed");
  const initial = fixture.tip(TARGET);
  fixture.git(["tag", "-a", "v1", initial, "-m", "original release"]);
  const tip = fixture.commit(TARGET, { "product.txt": "later product" });
  fixture.git(["tag", "-a", "v2", tip, "-m", "second release"]);
  const tags = [initial, tip].map((commit, i) => {
    const name = `v${i + 1}`;
    return { name, object: fixture.git(["rev-parse", `refs/tags/${name}`]), commit };
  });
  const expected = { tip, tags };
  const root = createTempDir("first-product-seed-output-");
  const prepare = (seed = expected) => rehearseFirstSeed(fixture.repository, root, fixture.root, TARGET, seed, fixture.repository.timeoutMs);
  assert.deepEqual(prepare(), { status: "created", product: tip, tree: fixture.git(["rev-parse", `${tip}^{tree}`]), tags });
  assert.throws(() => prepare({ tip: initial, tags }), /source branch moved/u);
  assert.throws(() => prepare({ tip, tags: tags.slice(1) }), /tag inventory changed/u);
  assert.throws(() => prepare({ tip, tags: [{ ...tags[0]!, object: tip }, tags[1]!] }), /source tag moved/u);
  fixture.git(["tag", "-a", "side", fixture.tip(SOURCE), "-m", "other branch"]);
  const side = { name: "side", object: fixture.git(["rev-parse", "refs/tags/side"]), commit: fixture.tip(SOURCE) };
  assert.throws(() => prepare({ tip, tags: [...tags, side] }), /first-parent history/u);
  assert.deepEqual(readdirSync(root), []);
});

test("The file receiver creates the whole seed together and refuses preexisting or raced refs", () => {
  const fixture = promotionFixture("first-seed-file-offer");
  const initial = fixture.tip(TARGET);
  fixture.git(["tag", "-a", "v1", initial, "-m", "historical release"]);
  const tip = fixture.commit(TARGET, { "product.txt": "published product" });
  const name = "refs/tags/v1";
  const tag = fixture.git(["rev-parse", name]);
  const product = "refs/heads/product";
  const expected = { tip, tags: [{ name: "v1", object: tag, commit: initial }] };
  const temporary = createTempDir("first-seed-file-senders-");

  for (const variant of ["fresh", "ancestor", "partial", "identical", "race-ancestor", "race-identical", "race-tag", "no-atomic", "dangling-symbolic"]) {
    const receiver = { ...fixture.repository, root: createTempDir("first-seed-file-receiver-") };
    const git = (argv: string[]) => gitOutput(receiver, argv).stdout.toString("utf8").trim();
    git(["init", "--bare", "--template=", "."]);
    // Use a disjoint default, and preload fixture objects only for the cases that need
    // another writer to install refs. The fresh receiver gets the actual graph by push.
    git(["fetch", "--no-tags", fixture.root, `refs/heads/${SOURCE}:refs/heads/main`]);
    const main = git(["rev-parse", "refs/heads/main"]);
    if (variant !== "fresh") git(["fetch", "--no-tags", fixture.root, `refs/heads/${TARGET}:refs/fixture/tip`, `${name}:refs/fixture/tag`]);
    const before = new Map([["refs/heads/main", main]]);
    if (variant === "ancestor") before.set(product, initial);
    if (variant === "partial" || variant === "identical") before.set(name, tag);
    if (variant === "identical") before.set(product, tip);
    for (const [ref, oid] of before) git(["update-ref", ref, oid]);
    if (variant === "dangling-symbolic") git(["symbolic-ref", product, "refs/heads/missing"]);
    if (variant === "no-atomic") git(["config", "receive.advertiseAtomic", "false"]);
    if (variant.startsWith("race-")) {
      const ref = variant === "race-tag" ? name : product;
      const oid = variant === "race-tag" ? tag : variant === "race-identical" ? tip : initial;
      // receive-pack has advertised absence but has not yet obtained the ref locks.
      // This separate git process sees the receiver's existing object store.
      const hooks = join(receiver.root, "hooks");
      mkdirSync(hooks);
      const program = [
        `#!${process.execPath}`,
        `require("node:child_process").execFileSync(${JSON.stringify(receiver.executable)}, ${JSON.stringify(["-C", receiver.root, "update-ref", ref, oid, "0".repeat(40)])}, { env: { GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" } });`,
        "",
      ];
      writeFileSync(join(hooks, "pre-receive"), program.join("\n"), { mode: 0o700 });
      before.set(ref, oid);
    }
    const transfer = () => rehearseFirstSeedToFile(receiver, temporary, fixture.root, TARGET, expected, receiver.timeoutMs, receiver.timeoutMs);
    if (variant === "fresh") {
      assert.equal(transfer().status, "created");
      before.set(product, tip);
      before.set(name, tag);
      assert.equal(git(["rev-parse", `${name}^{commit}`]), initial);
    } else if (variant === "dangling-symbolic") {
      assert.throws(transfer, /direct ref/u);
      assert.equal(git(["symbolic-ref", product]), "refs/heads/missing");
    } else {
      assert.throws(transfer, /atomic first-seed offer was refused/u, variant);
    }
    const actual = git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/heads", "refs/tags"]);
    assert.deepEqual(actual.split("\n").sort(), [...before].map(([ref, oid]) => `${ref} ${oid}`).sort(), variant);
    assert.deepEqual(readdirSync(temporary), []);
  }
});

test("The branch-only rehearsal verifies the historical tags and transfers only the product branch", () => {
  const fixture = promotionFixture("product-branch-seed");
  const first = fixture.tip(TARGET);
  fixture.git(["tag", "-a", "v1", first, "-m", "original release"]);
  const tip = fixture.commit(TARGET, { "later.txt": "published product" });
  const tag = { name: "v1", object: fixture.git(["rev-parse", "refs/tags/v1"]), commit: first };
  const receiver = { ...fixture.repository, root: createTempDir("product-branch-receiver-") };
  const git = (argv: string[]) => gitOutput(receiver, argv).stdout.toString("utf8").trim();
  git(["init", "--bare", "--template=", "."]);
  git(["fetch", "--no-tags", fixture.root, `refs/heads/${SOURCE}:refs/heads/main`]);
  const refs = () => git(["for-each-ref", "--format=%(refname) %(objectname)"]).split("\n");
  const before = refs();
  const senders = createTempDir("product-branch-senders-");
  const transfer = (tags: typeof tag[]) => rehearseProductBranchToFile(receiver, senders, fixture.root, TARGET,
    { tip, tags }, receiver.timeoutMs, receiver.timeoutMs);
  assert.throws(() => transfer([]), /tag inventory changed/u);
  assert.throws(() => transfer([{ ...tag, object: tip }]), /source tag moved/u);
  assert.deepEqual(refs(), before);
  assert.deepEqual(transfer([tag]), {
    createdRef: "refs/heads/product", product: tip, tree: fixture.git(["rev-parse", `${tip}^{tree}`]), verifiedSourceTags: [tag],
  });
  const after = [...before, `refs/heads/product ${tip}`].sort();
  assert.deepEqual(refs(), after);
  assert.throws(() => transfer([tag]), /atomic first-seed offer was refused/u);
  assert.deepEqual(refs(), after);
  assert.deepEqual(readdirSync(senders), []);
});

test("seed installation is create-only, refuses partial or conflicting refs, and recognizes a complete exact recovery", () => {
  const fixture = promotionFixture("first-seed-refs");
  const initial = fixture.tip(TARGET);
  const tip = fixture.commit(TARGET, { "product.txt": "next" });
  fixture.git(["tag", "-a", "v1", initial, "-m", "published"]);
  const object = fixture.git(["rev-parse", "refs/tags/v1"]);
  const expected = { tip, tags: [{ name: "v1", object, commit: initial }] };
  const local = { ...fixture.repository, root: createTempDir("first-seed-bare-") };
  const git = (args: string[]) => gitOutput(local, args).stdout.toString("utf8").trim();
  git(["init", "--bare", "--template=", "."]);
  git(["fetch", "--no-tags", "--no-write-fetch-head", fixture.root, `refs/heads/${TARGET}:refs/seed-input/head`, "refs/tags/v1:refs/seed-input/tag"]);
  git(["update-ref", "refs/heads/product", initial]);
  assert.throws(() => createFirstSeedRefs(local, expected), /already exist/u);
  assert.equal(git(["rev-parse", "refs/heads/product"]), initial);
  assert.equal(git(["tag", "--list"]), "");
  git(["update-ref", "-d", "refs/heads/product", initial]);
  assert.throws(() => createFirstSeedRefs(local, { tip, tags: [{ name: "v1", object: initial, commit: initial }] }), /annotated tag/u);
  assert.throws(() => createFirstSeedRefs(local, { tip, tags: [{ name: "renamed", object, commit: initial }] }), /declared name/u);
  git(["symbolic-ref", "refs/heads/product", "refs/heads/missing"]);
  assert.throws(() => createFirstSeedRefs(local, expected), /direct ref/u);
  git(["symbolic-ref", "--delete", "refs/heads/product"]);
  assert.equal(createFirstSeedRefs(local, expected), "created");
  assert.equal(createFirstSeedRefs(local, expected), "already-present");
  assert.equal(git(["rev-parse", "refs/tags/v1"]), object);
  assert.equal(git(["rev-parse", "refs/tags/v1^{commit}"]), initial);
});

test("a hosted rehearsal binds the dispatch and both closing repository names to the reviewed IDs", async () => {
  const fake = fakeGithub();
  const client = githubClient(fake.endpoint(), memoryCredential("reader", fake.userToken("reader")));
  const source = { id: 1, full_name: "example/preview", default_branch: "main", private: false };
  const destination = { id: 2, full_name: "example/development", default_branch: "main", private: false };
  for (const repository of [source, destination]) {
    fake.objects.set(`/repositories/${repository.id}`, repository);
    fake.objects.set(`/repos/${repository.full_name}`, repository);
  }
  const tip = "1".repeat(40);
  const tags = [{ name: "v1", object: "2".repeat(40), commit: tip }];
  const reviewed = { sourceRepositoryId: 1, destinationRepositoryId: 2, tip, tags };
  const preview = { name: "preview", fullName: source.full_name, webUrl: "https://example.invalid/example/preview", pagesUrl: "", pagesBasePath: "", docsUrl: "" };
  const roles = { owner: "example", name: "development", fullName: destination.full_name, preview };
  const trunkPath = `/repos/${destination.full_name}`;
  fake.objects.set(`${trunkPath}/git/ref/heads/main`, { object: { sha: tip } });
  const run = (id: string, onPrepared?: () => void) => inspectFirstSeed(reviewed, roles, client, id, () => {
    onPrepared?.();
    return { status: "created", product: tip, tree: "3".repeat(40), tags };
  });
  await assert.rejects(run("3"), /dispatch did not originate/u);
  assert.equal(fake.requests.length, 0);
  assert.equal((await run("2")).destinationState, "absent");
  fake.objects.set(`${trunkPath}/git/ref/heads/product`, { object: { sha: tip } });
  await assert.rejects(run("2"), /partial or different/u);
  fake.objects.set(`${trunkPath}/git/ref/tags/v1`, { ref: "refs/tags/v1", object: { type: "tag", sha: tags[0]!.object } });
  assert.equal((await run("2")).destinationState, "identical");
  await assert.rejects(run("2", () => fake.objects.set(trunkPath, { ...destination, id: 3 })), /ID differs/u);
});
