import { describe, test } from "node:test";
import { execSync } from "node:child_process";
import { strict as assert } from "node:assert";
import { lstatSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ROOT_POLICY } from "../../src/kernel/root-policy.ts";
import { indexEntries } from "../../src/git/index-entries.ts";
import { repositoryRootCapabilityExpectedNativeFileMode } from "../../src/filesystem/repository-root-capability-contracts.ts";
import { createTempDir } from "../support/temp-dir.ts";

const REPO_ROOT = new URL("../../", import.meta.url).pathname;

function gitStatusShort(): string {
  return execSync("git status --short", {
    cwd: REPO_ROOT,
    encoding: "utf8",
    timeout: 10000,
  }).trimEnd();
}

// A short-format porcelain entry means uncommitted work unless it is one of
// the two classes that never carry any: `??` (untracked) and `!!` (ignored).
// Declared once so the guard and its own class-boundary check judge the
// spelling the same way instead of drifting into two answers.
const meansUncommittedWork = (line: string): boolean =>
  !line.startsWith("??") && !line.startsWith("!!");

describe("Git freshness (commit after each round so git stays a reliable restore source)", () => {
  test("the working tree matches the committed state (no stale index)", () => {
    const status = gitStatusShort();
    // Short-format porcelain marks each entry with a two-column XY code:
    // column X is the state staged into the index, column Y is the state of
    // the working tree. Uncommitted work is present when EITHER column names
    // a real change, and the only entries that never mean uncommitted work
    // are `??` (untracked) and `!!` (ignored). A filter that looks only for
    // worktree-side spellings such as " M" misses everything `git add` has
    // already staged — "M ", "A ", "AM", "R ", "D " sit in the first column
    // and leave `git status` looking exactly like a clean tree that is not
    // one. Judging the entry kind instead of memorizing prefix spellings
    // covers every staged state, including ones this tree has not met yet.
    const stale = status
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .filter(meansUncommittedWork);
    assert.equal(
      stale.length,
      0,
      `Git index is stale — ${stale.length} tracked file(s) are modified but not committed ` +
        `(staged or unstaged). The coordinator commits the working tree after each ` +
        `round, because git checkout/restore/reset --hard only ever restores the committed ` +
        `state and a stale index means those commands destroy the uncommitted rest. ` +
        `Commit now:\n  ` +
        stale.slice(0, 20).join("\n  "),
    );
  });

  test("every status entry that is neither untracked nor ignored is uncommitted work", () => {
    // The classifier above sees status as KINDS, not spellings: the two
    // classes it admits (untracked, ignored) are the only ones with nothing
    // staged or modified, and everything else — staged-only, worktree-only,
    // both — must be counted. This asserts the class boundary itself on
    // representative spellings, so a future edit to the filter cannot
    // quietly re-narrow it to worktree-side entries while the stale arm
    // keeps passing on an empty tree.
    const statuses = [
      { line: "?? notes.txt", verdict: false }, // untracked: new work, acceptable
      { line: "!! cache.bin", verdict: false }, // ignored: no opinion, acceptable
      { line: " M tracked.ts", verdict: true }, // worktree-modified, unstaged
      { line: "M  tracked.ts", verdict: true }, // staged-modified, the miss this repairs
      { line: "MM tracked.ts", verdict: true }, // staged AND worktree-modified
      { line: "A  added.ts", verdict: true }, // staged-new
      { line: "AM added.ts", verdict: true }, // staged-new then edited
      { line: " D tracked.ts", verdict: true }, // worktree-deleted
      { line: "D  tracked.ts", verdict: true }, // staged-deleted
      { line: "R  old.ts -> new.ts", verdict: true }, // staged-rename
    ];
    for (const { line, verdict } of statuses) {
      assert.equal(
        meansUncommittedWork(line),
        verdict,
        `the classifier reads ${JSON.stringify(line)} as ${verdict ? "uncommitted work" : "freshness-free"} — ` +
          `any other answer re-opens the staged-vs-unstaged confusion`,
      );
    }
  });

  test("the stale-index arm sees staged-but-uncommitted work, planted in a scratch repo", () => {
    // The classifier is proven above on spellings; this plant proves the
    // verdict against git itself. A scratch repo is driven to the only shape
    // the arm was blind to — a file modified and `git add`ed but never
    // committed — and the arm's own classifier must count that entry as
    // uncommitted work. It must also count nothing once the entry is
    // un-staged, so the plant exercises the boundary in both directions
    // rather than asserting the presence of a flag.
    const scratch = createTempDir("git-freshness-staged-");
    const git = (args: string) =>
      execSync(`git ${args}`, { cwd: scratch, encoding: "utf8" }).trim();
    const staleCount = () =>
      git("status --short")
        .split("\n")
        .filter((line) => line.trim().length > 0)
        .filter(meansUncommittedWork).length;
    git('init -q -b master');
    git('config user.email plant@example.invalid');
    git('config user.name plant');
    writeFileSync(join(scratch, "seed.txt"), "seed\n");
    git('add seed.txt');
    git('commit -q -m seed');
    assert.equal(staleCount(), 0, "a clean scratch repo must read fresh");

    // The plant: modify and STAGE, but do not commit.
    writeFileSync(join(scratch, "seed.txt"), "seed\nstaged change\n");
    git('add seed.txt');
    assert.equal(
      git("status --short").startsWith("M  "),
      true,
      `the plant must produce a staged-only entry; short status was: ${JSON.stringify(git("status --short"))}`,
    );
    assert.equal(
      staleCount(),
      1,
      "a file staged but not committed is uncommitted work — the stale-index arm must not be blind to the first status column",
    );

    // And the other direction: undo the staging, restore the bytes, and the
    // arm reads fresh again — a verdict that only ever red flags nothing.
    git('reset -q HEAD -- seed.txt');
    git('checkout -q -- seed.txt');
    assert.equal(staleCount(), 0, "restoring the staged bytes must read fresh again");
  });

  test("the HEAD commit exists (git is initialized + has history)", () => {
    const head = execSync("git rev-parse --short HEAD", {
      cwd: REPO_ROOT,
      encoding: "utf8",
      timeout: 5000,
    }).trim();
    assert.match(head, /^[0-9a-f]{7,}$/, `HEAD commit should be a short SHA, got: ${head}`);
  });
});

/**
 * Git records the executable class, while the checkout creator and file
 * writers determine its remaining permission bits. The shared index reader
 * supplies the tracked population, and the same raw-file policy as checkout
 * settlement determines whether a file must stay private. Non-executable
 * public source keeps the group-read floor; every classified private file
 * has its exact mode, regardless of the executable class recorded by Git.
 */
const NON_OWNER_PERMISSIONS = 0o077;
const GROUP_READ = 0o040;
type TrackedMode = Readonly<{ path: string; indexMode: string; diskMode: number }>;

/** One policy judgement shared by the live census and its planted inputs. */
function sourceModeFailure(file: TrackedMode): string | null {
  const expected = repositoryRootCapabilityExpectedNativeFileMode(file.path);
  if ((expected & NON_OWNER_PERMISSIONS) === 0) {
    return file.diskMode === expected ? null :
      `${JSON.stringify(file.path)} classified private: ${file.diskMode.toString(8)} instead of ${expected.toString(8)}`;
  }
  if (file.indexMode !== "100644") return null;
  return (file.diskMode & GROUP_READ) !== 0 ? null :
    `${JSON.stringify(file.path)} is no longer group-readable (${file.diskMode.toString(8)})`;
}

describe("tracked file modes retain the shared checkout policy", () => {
  test("tracked non-executable public source stays group-readable and every classified private file keeps its exact mode", () => {
    const tracked: TrackedMode[] = indexEntries(REPO_ROOT, "directory")
      .filter((entry) => entry.stage === 0)
      .flatMap((entry) => {
        const stats = lstatSync(join(REPO_ROOT, entry.path), { throwIfNoEntry: false });
        // A deleted tracked file stays the freshness arm's subject. Any
        // other I/O refusal propagates instead of hiding a lost census.
        return stats?.isFile() === true
          ? [{ path: entry.path, indexMode: entry.mode, diskMode: stats.mode & 0o7777 }]
          : [];
      });
    assert.ok(tracked.length > 500,
      `only ${tracked.length} tracked files were read — the mode census lost its universe`);
    const nonExec = tracked.filter((file) => file.indexMode === "100644");
    assert.ok(nonExec.length > 500, `only ${nonExec.length} tracked non-executable files were found`);

    const configBasename = ROOT_POLICY.configuration.basename;
    const configFile = nonExec.find((file) => file.path === configBasename);
    assert.ok(configFile !== undefined, `${configBasename} is not tracked — the private policy has no loader subject`);
    const requiredConfigMode = Number.parseInt(ROOT_POLICY.configuration.requiredConfigFileMode, 8);
    assert.equal(repositoryRootCapabilityExpectedNativeFileMode(configBasename), requiredConfigMode,
      "the canonical classifier and loader must agree about the configuration document");
    assert.equal(configFile.diskMode, requiredConfigMode,
      `${configBasename} must retain its loader's exact private mode`);

    const failures = tracked.flatMap((file) => {
      const failure = sourceModeFailure(file);
      return failure === null ? [] : [failure];
    });
    assert.deepEqual(failures, [],
      `${failures.length} tracked file mode(s) violate the shared checkout policy. ` +
        "Git records only the executable class. Repair the common creator or writer, " +
        "using the same policy as checkout settlement.\n  " + failures.slice(0, 20).join("\n  "));
  });

  test("the mode judgement distinguishes public readability from every classified private file", () => {
    const publicPath = "src/mode-fixture.ts";
    const publicMode = ROOT_POLICY.filesystem.rawFileModes.source;
    assert.equal(sourceModeFailure({ path: publicPath, indexMode: "100644", diskMode: publicMode }), null);
    assert.equal(sourceModeFailure({ path: publicPath, indexMode: "100644", diskMode: publicMode | 0o020 }), null,
      "existing group-write permission does not remove group readability");
    assert.match(sourceModeFailure({ path: publicPath, indexMode: "100644", diskMode: publicMode & ~NON_OWNER_PERMISSIONS }) ?? "",
      /no longer group-readable/u);

    assert.equal(sourceModeFailure({ path: "run.sh", indexMode: "100755", diskMode: 0o700 }), null,
      "public executable installation is judged by its existing execute-bit owner");

    const [suffix] = ROOT_POLICY.filesystem.fileModeClassification.configSuffixes;
    assert.ok(suffix !== undefined, "the private classification fixtures need a declared config suffix");
    for (const path of [ROOT_POLICY.configuration.basename, `nested/other${suffix}`, `src/line\nbreak${suffix}`]) {
      const required = repositoryRootCapabilityExpectedNativeFileMode(path);
      assert.equal(required, ROOT_POLICY.filesystem.rawFileModes.config, path);
      for (const indexMode of ["100644", "100755"]) {
        assert.equal(sourceModeFailure({ path, indexMode, diskMode: required }), null, path);
        for (const addedPermission of [GROUP_READ, 0o004, 0o100]) {
          assert.match(sourceModeFailure({ path, indexMode, diskMode: required | addedPermission }) ?? "",
            /classified private/u, `${JSON.stringify(path)} must retain its exact private mode`);
        }
      }
    }
  });
});
