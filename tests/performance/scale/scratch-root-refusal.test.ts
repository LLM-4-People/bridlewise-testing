// @vitest-environment node
import { AssertionError } from "node:assert/strict";
import { readPreparedProfileFixture } from "../lib/perf-harness.ts";
import { describe, expect, test, vi } from "vitest";
import { chmodSync, existsSync, linkSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

import {
  defaultFixtureDirectory,
  PERF_SCRATCH_ROOT_ENV,
  prepareFixture,
  prepareCockpitFixture,
  scratchRootParentOrRefuse,
} from "./prepare-fixture.ts";

import { reapStacks, startStack } from "./stack.ts";
import { createTempDir } from "../../helpers/temp-dir.ts";
import { verifyPassword } from "../../../server/auth/auth.ts";
import { resetServerConfig, serverConfig } from "../../../server/kernel/config.ts";
import { DbClient } from "../../../server/db/client.ts";
import { admitKeyHome } from "../../../engine/src/filesystem/self-protection/key-home.ts";

const REPO_ROOT = resolve(process.cwd());

// Fixture databases and keys use the private disk root even when the test runner uses a shared TMPDIR.
function scaleTestDirectory(prefix: string): string {
  return createTempDir(prefix, { besidePath: join(scratchRootParentOrRefuse(), prefix) });
}

describe("performance scratch directory admission", () => {
  test("the default uses the caller's cache and creates private directories", () => {
    const cache = scaleTestDirectory("scale-cache-");
    vi.stubEnv("XDG_CACHE_HOME", cache);
    vi.stubEnv(PERF_SCRATCH_ROOT_ENV, undefined);
    try {
      const directory = scratchRootParentOrRefuse();
      expect(directory.startsWith(cache + "/")).toBe(true);
      expect(statSync(directory).mode & 0o777).toBe(0o700);
      expect(defaultFixtureDirectory("tiny")).toBe(join(directory, "tiny"));
      expect(() => defaultFixtureDirectory("../outside")).toThrow(/Unknown scale fixture profile/);
    } finally { vi.unstubAllEnvs(); }
  });

  test("an override cannot resurrect a missing parent or reuse a shared folder", () => {
    const base = scaleTestDirectory("scale-explicit-");
    const missing = join(base, "retired", "scratch");
    vi.stubEnv(PERF_SCRATCH_ROOT_ENV, missing);
    try {
      expect(() => scratchRootParentOrRefuse()).toThrow(/parent directory .* does not exist/);
      expect(existsSync(dirname(missing))).toBe(false);
      const shared = join(base, "shared");
      mkdirSync(shared);
      chmodSync(shared, 0o755);
      expect(() => scratchRootParentOrRefuse(shared)).toThrow(/can be read by other users/);
      expect(statSync(shared).mode & 0o777).toBe(0o755);
    } finally { vi.unstubAllEnvs(); }
  });

  test("the stack refuses a linked ledger before reading or removing it", async () => {
    const root = scaleTestDirectory("scale-ledger-");
    const sibling = scaleTestDirectory("scale-ledger-witness-");
    const external = join(sibling, "sentinel.json");
    writeFileSync(external, "[]");
    const ledger = join(root, "running-stacks.json");
    linkSync(external, ledger);
    vi.stubEnv(PERF_SCRATCH_ROOT_ENV, root);
    try {
      await expect(startStack("cockpit")).rejects.toThrow(/Unknown scale fixture profile/);
      expect(() => reapStacks()).toThrow(/Unsafe performance scratch entry: running-stacks.json/);
      expect(readFileSync(external, "utf8")).toBe("[]");
      expect(existsSync(ledger)).toBe(true);
    } finally { vi.unstubAllEnvs(); }
  });

  test("a shared known-profile folder is refused before the stack touches its ledger", async () => {
    const root = scaleTestDirectory("scale-shared-profile-");
    const profile = join(root, "tiny");
    mkdirSync(profile);
    chmodSync(profile, 0o755);
    const ledger = join(root, "running-stacks.json");
    writeFileSync(ledger, "[]");
    vi.stubEnv(PERF_SCRATCH_ROOT_ENV, root);
    try {
      await expect(startStack("tiny")).rejects.toThrow(/can be read by other users/);
      expect(readFileSync(ledger, "utf8")).toBe("[]");
      expect(statSync(profile).mode & 0o777).toBe(0o755);
    } finally { vi.unstubAllEnvs(); }
  });

  test("both fixture constructors refuse a protected destination before creating it", async () => {
    const base = scaleTestDirectory("scale-alias-");
    const alias = join(base, "checkout");
    symlinkSync(REPO_ROOT, alias, "dir");
    const path = join(alias, basename(base));
    await expect(prepareFixture("tiny", path)).rejects.toThrow(/Performance scratch root overlaps/);
    await expect(prepareCockpitFixture(path)).rejects.toThrow(/Performance scratch root overlaps/);
    expect(existsSync(path)).toBe(false);
    expect(() => scratchRootParentOrRefuse("/tmp")).toThrow(/Performance scratch root overlaps/);
  });
});

test("cockpit preparation refuses existing data before opening a writer", async () => {
  const directory = scaleTestDirectory("profile-owned-refusal-");
  const file = join(directory, "db", "projection.db");
  mkdirSync(join(directory, "db"));
  writeFileSync(file, "existing caller data must survive refusal");
  await expect(prepareCockpitFixture(directory)).rejects.toThrowError(expect.objectContaining({ constructor: AssertionError, code: "ERR_ASSERTION", message: expect.stringContaining("fresh cockpit fixture path required") }));
  expect(readFileSync(file, "utf8")).toBe("existing caller data must survive refusal");
  expect(existsSync(join(directory, "keys"))).toBe(false);
  expect(existsSync(join(directory, "profile-manifest.json"))).toBe(false);
});


test("cockpit preparation adopts the migration-seeded admin instead of colliding on it", async () => {
  // ── THE DEFECT, WHICH WAS REPRODUCED AT THE CURRENT BYTES ────────────
  //
  // Receipt: docs/findings/recovery/evidence/fix06-runtime/profile/
  // fixture-repro-prepare.log.txt — the direct fixture CLI, run with
  // HARNESS_WEB_AUTH_PASSWORD set against a fresh path, died at native
  // exit 1 with `UNIQUE constraint failed: users.username`. The mechanism:
  // prepare requires that password, then opens its fresh DbClient — whose
  // v12 migration seeds the configured admin (serverConfig.authUsername,
  // hashed from the same environment password) — and then created that
  // identity AGAIN, spelled as a literal. Two creators, one UNIQUE
  // column, no owner of the decision.
  //
  // ── THE §41 SEARCH, RECORDED ─────────────────────────────────────────
  //
  // Q1 — was anything already supposed to catch it? No. This file's cockpit
  // arms cover the REFUSALS (existing caller data, manifest shape); the
  // happy-path prepare had never run inside the suite — the corpus build
  // was reached only through the manual CLI, which is exactly how a
  // collision survived every green run to be found by the F2 profile
  // reproduction.
  //
  // Q2 — is anything similar? No other test drives prepare against a
  // database the migrations have already seeded, and none sets the auth
  // password env and re-resolves the config singleton to make the seed
  // happen in-process.
  //
  // ── WHY THIS DRIVE ───────────────────────────────────────────────────
  //
  // The password env is set and serverConfig re-resolved, so the v12
  // migration — running on prepare's OWN fresh connection, inside this
  // process — seeds the admin exactly as the CLI run does. On the old
  // bytes this test is red BY CONSTRUCTION: the seeded row exists, and
  // prepare's blind createUser('admin') dies with the same
  // UNIQUE-constraint failure the receipt recorded. The assertions then
  // prove the fix is an ADOPTION and not a swallow: exactly one identity,
  // the configured one, still the first admin, and its password is the
  // caller's — the login contract the profile depends on.
  const password = "cockpit-seeded-admin-login-password";
  process.env["HARNESS_WEB_AUTH_PASSWORD"] = password;
  resetServerConfig();
  try {
    // THE PREMISE, WITNESSED (§36): the v12 seed is what makes the old blind
    // createUser a collision, so the seed is OBSERVED under this process's
    // config state before prepare is judged — a silent drift in the seeding
    // condition or the reset would otherwise flip this test to prepare's
    // createUser arm and stay green over a dead premise.
    const witnessDir = scaleTestDirectory("profile-seed-witness-");
    const witnessHome = admitKeyHome(join(witnessDir, "keys"), [{ path: join(witnessDir, "db"), what: "the witness database folder" }]);
    const witness = new DbClient({ path: join(witnessDir, "db", "witness.db"), keyHome: witnessHome });
    try {
      expect(witness.countUsers(), "v12 seeds the configured admin on a fresh connection under this env").toBe(1);
      const seededAdmin = witness.getUserByUsername(serverConfig.authUsername);
      if (seededAdmin === null) throw new Error(`the v12 seed produced no ${serverConfig.authUsername} row`);
      expect(seededAdmin.is_admin, "the seed makes the configured identity the FIRST admin").toBe(1);
    } finally {
      witness.close();
    }
    const directory = scaleTestDirectory("profile-seeded-admin-");
    const prepared = await prepareCockpitFixture(directory);
    expect(existsSync(prepared.manifestPath), "a completed preparation writes its manifest").toBe(true);
    // The manifest type declares keyHome as a plain path; the client wants it
    // admitted — the same door prepare went through, re-asked for the read.
    const keyHome = admitKeyHome(prepared.keyHome, [{ path: dirname(prepared.dbPath), what: "the fixture's database folder" }]);
    const db = new DbClient({ path: prepared.dbPath, keyHome, readOnly: true });
    try {
      expect(db.countUsers(), "the fixture ADOPTED the seeded admin — a second identity is the old defect").toBe(1);
      const admin = db.getUserByUsername(serverConfig.authUsername);
      if (admin === null) throw new Error(`the prepared fixture has no ${serverConfig.authUsername} row`);
      expect(admin.is_admin, "the fixture admin is the seeded FIRST user, not a late non-admin row").toBe(1);
      expect(await verifyPassword(password, admin.password_hash), "the fixture admin's password is the caller's — the profile logs in with the same variable").toBe(true);
    } finally {
      db.close();
    }
  } finally {
    delete process.env["HARNESS_WEB_AUTH_PASSWORD"];
    resetServerConfig();
  }
});


test("prepared cockpit manifests require complete distinct populations before login", () => {
  const directory = scaleTestDirectory("profile-manifest-refusal-");
  const path = join(directory, "profile.json");
  const fixture = { dbPath: join(directory, "db", "projection.db"), keyHome: join(directory, "keys"), closedBeforeServing: true, projectIds: Array.from({ length: 10000 }, (_, index) => `p${index}`), chatIds: Array.from({ length: 10000 }, (_, index) => `c${index}`), longChat: { projectId: "p0", chatId: "c0", messageCount: 1000, messageIds: Array.from({ length: 1000 }, (_, index) => `m${index}`) } };
  const refused = (reason: string) => expect.objectContaining({ constructor: AssertionError, code: "ERR_ASSERTION", message: expect.stringContaining(reason) });
  expect(() => readPreparedProfileFixture(undefined)).toThrowError(refused("HARNESS_PERF_FIXTURE_PATH must name"));
  writeFileSync(path, JSON.stringify(fixture));
  expect(readPreparedProfileFixture(path)).toEqual(fixture);
  fixture.projectIds[9999] = fixture.projectIds[0]!;
  writeFileSync(path, JSON.stringify(fixture));
  expect(() => readPreparedProfileFixture(path)).toThrowError(refused("projects distinct prepared population"));
  fixture.projectIds[9999] = "p9999";
  fixture.longChat.messageIds.pop();
  writeFileSync(path, JSON.stringify(fixture));
  expect(() => readPreparedProfileFixture(path)).toThrowError(refused("messages prepared population"));
});
