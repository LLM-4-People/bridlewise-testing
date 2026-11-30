import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { admitPrivateHome, EVIDENCE_HOME } from "../../src/filesystem/private-home.ts";
import { admitPrivateStorageDirectory, admitPrivateStorageFile, openPrivateStateRoot, resolvePrivateTemporaryRoot } from "../../src/filesystem/temporary-root.ts";
import { createScaleMemoryStore } from "../../src/memory/scale/memory-store-1b.ts";
import { resolveScaleConfig } from "../../src/memory/scale/scale-config.ts";
import { ContentStore } from "../../src/memory/unified/content-store.ts";
import { createUnifiedMemoryStore } from "../../src/memory/unified/unified-memory-store.ts";
import { resolveUnifiedConfig } from "../../src/memory/unified/unified-config.ts";
import { createSharedMemoryStore } from "../../src/shared/memory/shared-memory-store.ts";
import { resolveSharedMemoryConfig } from "../../src/shared/memory/memory-config.ts";
import { buildMemoryEntry } from "../../src/shared/memory/memory-entry.ts";
import { createStorage } from "../../src/shared/memory/storage/backend.ts";
import { createAppendLogStorage } from "../../src/shared/memory/storage/append-log-backend.ts";
import { createJsonStorage } from "../../src/shared/memory/storage/json-backend.ts";
import { createMsgpackStorage } from "../../src/shared/memory/storage/msgpack-backend.ts";
import { createSqliteStorage } from "../../src/shared/memory/storage/sqlite-backend.ts";
import { createTempDir } from "../support/temp-dir.ts";

const HARNESS = fileURLToPath(new URL("../../", import.meta.url));
const FACTORIES = { json: createJsonStorage, msgpack: createMsgpackStorage, "append-log": createAppendLogStorage, sqlite: createSqliteStorage };

function withEnvironment<T>(values: Readonly<Record<string, string | undefined>>, operation: () => T): T {
  const previous = Object.fromEntries(Object.keys(values).map((key) => [key, process.env[key]]));
  try {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    return operation();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  }
}

test("unset temp settings create one private stable cache parent that survives a launcher exit", () => {
  const root = createTempDir("memory-private-default-");
  const cache = join(root, "cache");
  const module = new URL("../../src/filesystem/temporary-root.ts", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import {resolvePrivateTemporaryRoot} from ${JSON.stringify(module)};
    console.log(resolvePrivateTemporaryRoot(${JSON.stringify(HARNESS)}));
  `], { encoding: "utf8", env: { ...process.env, TMPDIR: "", TMP: "", TEMP: "", XDG_CACHE_HOME: cache }, timeout: 60_000 });
  assert.equal(child.status, 0, child.stderr);
  const selected = child.stdout.trim();
  assert.ok(selected.startsWith(`${cache}/`));
  assert.equal(statSync(selected).mode & 0o777, 0o700);
  assert.deepEqual(readdirSync(selected), []);
  assert.equal(statSync(cache).mode & 0o777, 0o700);
});

test("all configured temp aliases are judged before creation and unsafe cache defaults are refused", () => {
  const parent = createTempDir("memory-private-settings-");
  const missing = join(parent, "must-not-create");
  withEnvironment({ TMPDIR: missing, TMP: "/tmp", TEMP: missing }, () => {
    assert.throws(() => resolvePrivateTemporaryRoot(HARNESS), { code: "temporary_root_public" });
    assert.equal(existsSync(missing), false);
  });
  withEnvironment({ TMPDIR: missing, TMP: join(parent, "other"), TEMP: missing }, () => {
    assert.throws(() => resolvePrivateTemporaryRoot(HARNESS), { code: "temporary_root_conflicting_aliases" });
    assert.deepEqual(readdirSync(parent), []);
  });
  const alias = join(parent, "public");
  symlinkSync("/tmp", alias);
  withEnvironment({ TMPDIR: undefined, TMP: undefined, TEMP: undefined, XDG_CACHE_HOME: alias }, () => {
    assert.throws(() => resolvePrivateTemporaryRoot(HARNESS), { code: "temporary_root_public" });
    assert.deepEqual(readdirSync(parent), ["public"]);
  });
});

test("sensitive directories are private on creation and refuse unsafe ancestors before mkdir", () => {
  const parent = createTempDir("memory-private-ancestors-");
  const missing = join(parent, "one", "two");
  assert.equal(admitPrivateStorageDirectory(missing), missing);
  assert.equal(statSync(missing).mode & 0o777, 0o700);
  assert.equal(statSync(join(parent, "one")).mode & 0o777, 0o700);
  const writable = join(parent, "writable");
  mkdirSync(writable, { mode: 0o700 });
  chmodSync(writable, 0o777);
  assert.throws(() => admitPrivateStorageDirectory(join(writable, "absent")), { code: "path_parent_unsafe" });
  assert.deepEqual(readdirSync(writable), []);
  const alias = join(parent, "alias");
  symlinkSync(join(parent, "one"), alias);
  assert.throws(() => admitPrivateStorageDirectory(join(alias, "absent")), { code: "path_through_link" });
  assert.deepEqual(readdirSync(join(parent, "one")), ["two"]);
});

test("private-home overlap refusal precedes creating an absent directory", () => {
  const neighbour = createTempDir("memory-private-neighbour-");
  const missing = join(neighbour, "must-not-create");
  assert.throws(() => admitPrivateHome(EVIDENCE_HOME, missing, [{ path: neighbour, what: "synthetic neighbour" }]), { code: "evidence_store_not_disjoint" });
  assert.equal(existsSync(missing), false);
});

for (const backend of Object.keys(FACTORIES) as (keyof typeof FACTORIES)[]) {
  const factory = FACTORIES[backend];
  test(`${backend}: direct constructors reject public paths, leaf aliases and hardlinks without changing a sentinel`, () => {
    const parent = createTempDir(`memory-private-${backend}-`);
    for (const path of ["/tmp/not-created-memory-private", "/var/tmp/not-created-memory-private", "/proc/self/root/tmp/not-created-memory-private"]) {
      assert.throws(() => factory({ path }), { code: "temporary_root_public" });
    }
    const sentinel = join(parent, "sentinel");
    writeFileSync(sentinel, "synthetic sentinel", { mode: 0o600 });
    const alias = join(parent, "alias");
    symlinkSync(sentinel, alias);
    assert.throws(() => factory({ path: alias }), { code: "private_storage_file_unsafe" });
    unlinkSync(alias);
    symlinkSync(join(parent, "missing-target"), alias);
    assert.throws(() => factory({ path: alias }), { code: "private_storage_file_unsafe" });
    assert.equal(existsSync(join(parent, "missing-target")), false);
    unlinkSync(alias);
    linkSync(sentinel, alias);
    assert.throws(() => factory({ path: alias }), { code: "private_storage_file_unsafe" });
    assert.equal(readFileSync(sentinel, "utf8"), "synthetic sentinel");
  });
}

for (const backend of Object.keys(FACTORIES) as (keyof typeof FACTORIES)[]) {
  const factory = FACTORIES[backend];
  test(`${backend}: private empty storage works and new files use 0600`, () => {
    const parent = createTempDir(`memory-private-roundtrip-${backend}-`);
    const path = join(parent, "cold");
    const storage = factory({ path });
    try {
      assert.deepEqual(storage.load(), []);
      storage.flush([]);
      assert.equal(statSync(path).mode & 0o777, 0o600);
      assert.deepEqual(storage.load(), []);
    } finally { storage.close(); }
  });
}

for (const backend of ["json", "msgpack", "append-log"] as const) {
  const factory = FACTORIES[backend];
  test(`${backend}: deferred reads and writes recheck a replaced leaf`, () => {
    const parent = createTempDir("memory-private-deferred-");
    const path = join(parent, "cold");
    const storage = factory({ path });
    assert.deepEqual(storage.load(), []);
    assert.equal(existsSync(path), false, "an absent load must not create an empty JSON or MessagePack file");
    const sentinel = join(parent, "sentinel");
    writeFileSync(sentinel, "synthetic sentinel", { mode: 0o600 });
    symlinkSync(sentinel, path);
    assert.throws(() => storage.load(), { code: "private_storage_file_unsafe" });
    assert.throws(() => storage.flush([]), { code: "private_storage_file_unsafe" });
    if (storage.backend === "append-log") {
      const entry = buildMemoryEntry({ type: "fact", content: "synthetic fixture", provenance: "user" }, {
        tier: "cold", conversationId: "fixture", projectId: "fixture", timestamp: "2026-01-01T00:00:00Z", charsPerToken: 4,
      });
      assert.throws(() => storage.append(entry), { code: "private_storage_file_unsafe" });
    }
    assert.equal(readFileSync(sentinel, "utf8"), "synthetic sentinel");
    storage.close();
  });
}

test("broad existing leaf permissions are refused, never silently repaired", () => {
  const parent = createTempDir("memory-private-file-mode-");
  const path = join(parent, "cold");
  writeFileSync(path, "synthetic", { mode: 0o600 });
  chmodSync(path, 0o644);
  assert.throws(() => admitPrivateStorageFile(path), { code: "private_storage_file_unsafe" });
  assert.equal(statSync(path).mode & 0o777, 0o644);
  assert.equal(readFileSync(path, "utf8"), "synthetic");
});

test("public paths are refused by all factories before database or content creation", () => {
  const path = "/tmp/not-created-memory-private";
  for (const backend of Object.keys(FACTORIES) as (keyof typeof FACTORIES)[]) {
    assert.throws(() => createStorage({ backend, path }), { code: "temporary_root_public" });
  }
  assert.throws(() => createUnifiedMemoryStore(resolveUnifiedConfig(), { contentPath: path }), { code: "temporary_root_public" });
  assert.throws(() => createUnifiedMemoryStore(resolveUnifiedConfig({ contentStorePath: path })), { code: "temporary_root_public" });
  assert.throws(() => createScaleMemoryStore(resolveScaleConfig({ dataDir: path, shardCount: 1 })), { code: "temporary_root_public" });
});

test("backend swap refuses a replaced leaf before changing configuration or closing the old port", () => {
  const parent = createTempDir("memory-private-swap-");
  const path = join(parent, "cold");
  const store = createSharedMemoryStore({ config: resolveSharedMemoryConfig({ storage: { backend: "json", coldPath: path }, embeddings: { enabled: false } }) });
  store.flush();
  const saved = readFileSync(path);
  unlinkSync(path);
  const sentinel = join(parent, "sentinel");
  writeFileSync(sentinel, "synthetic sentinel", { mode: 0o600 });
  symlinkSync(sentinel, path);
  assert.throws(() => store.setStorageBackend("msgpack"), { code: "private_storage_file_unsafe" });
  assert.equal(store.config.storage.backend, "json");
  assert.equal(readFileSync(sentinel, "utf8"), "synthetic sentinel");
  unlinkSync(path);
  writeFileSync(path, saved, { mode: 0o600 });
  store.flush();
  store.close();
});

test("shard prefixes cannot escape the admitted data directory, even before that directory exists", () => {
  const parent = createTempDir("memory-private-shard-");
  const path = join(parent, "absent");
  for (const shardPrefix of ["../escape", "/absolute", "a/b", "nul\0name"]) {
    assert.throws(() => createScaleMemoryStore(resolveScaleConfig({ dataDir: path, shardPrefix, shardCount: 1 })), { code: "scale_shard_prefix_invalid" });
  }
  assert.deepEqual(readdirSync(parent), []);
});

test("both SQLite entry points refuse unsafe companion aliases and modes before creating the database", () => {
  for (const scale of [false, true]) {
    for (const suffix of ["-journal", "-wal", "-shm"]) {
      const parent = createTempDir("memory-private-sqlite-family-");
      const path = join(parent, scale ? "shard_0000.sqlite" : "cold.sqlite");
      const companion = `${path}${suffix}`;
      const sentinel = join(parent, "sentinel");
      writeFileSync(sentinel, "synthetic companion sentinel", { mode: 0o600 });
      symlinkSync(sentinel, companion);
      const open = () => scale
        ? createScaleMemoryStore(resolveScaleConfig({ dataDir: parent, shardCount: 1 }))
        : createSqliteStorage({ path });
      assert.throws(open, { code: "private_storage_file_unsafe" });
      assert.equal(existsSync(path), false);
      assert.equal(readFileSync(sentinel, "utf8"), "synthetic companion sentinel");
      unlinkSync(companion);
      writeFileSync(companion, "synthetic companion", { mode: 0o600 });
      chmodSync(companion, 0o644);
      assert.throws(open, { code: "private_storage_file_unsafe" });
      assert.equal(existsSync(path), false);
      assert.equal(readFileSync(companion, "utf8"), "synthetic companion");
    }
  }
});

test("a rejected later shard leaves every earlier database and its companions absent", () => {
  for (const suffix of ["", "-journal", "-wal", "-shm"]) {
    const dataDir = createTempDir("memory-private-late-shard-");
    const name = `shard_0001.sqlite${suffix}`;
    const sentinel = join(dataDir, name);
    writeFileSync(sentinel, "synthetic sentinel", { mode: 0o600 });
    chmodSync(sentinel, 0o644);
    assert.throws(() => createScaleMemoryStore(resolveScaleConfig({ dataDir, shardCount: 2 })), { code: "private_storage_file_unsafe" });
    assert.deepEqual(readdirSync(dataDir), [name]);
    assert.equal(readFileSync(sentinel, "utf8"), "synthetic sentinel");
  }
});

test("native initialization failure releases the failed shard and every earlier shard", () => {
  const dataDir = createTempDir("memory-private-shard-close-");
  const paths = ["shard_0000.sqlite", "shard_0001.sqlite"].map((name) => join(dataDir, name));
  for (const [index, path] of paths.entries()) {
    writeFileSync(path, "", { mode: 0o600 });
    const fixture = new DatabaseSync(path);
    try {
      fixture.exec("CREATE TABLE marker (value TEXT); INSERT INTO marker VALUES ('synthetic')");
      if (index === 1) fixture.exec("CREATE TABLE mem_fts (legacy_column TEXT)");
    } finally { fixture.close(); }
  }

  const config = resolveScaleConfig({ dataDir, shardCount: 2, journalMode: "DELETE" });
  assert.throws(() => createScaleMemoryStore(config), /mem_fts has no column named content/u);
  for (const path of paths) {
    const nextWriter = new DatabaseSync(path);
    try {
      nextWriter.exec("BEGIN EXCLUSIVE");
      assert.equal(nextWriter.prepare("SELECT value FROM marker").get()?.value, "synthetic");
      nextWriter.exec("ROLLBACK");
    } finally { nextWriter.close(); }
  }
});

test("a closed scale store cannot destroy a database another writer has reopened", () => {
  const dataDir = createTempDir("memory-private-scale-ownership-");
  const store = createScaleMemoryStore(resolveScaleConfig({ dataDir, shardCount: 1 }));
  store.close();
  const path = join(dataDir, "shard_0000.sqlite");
  const nextWriter = new DatabaseSync(path);
  try {
    nextWriter.exec("CREATE TABLE marker (value TEXT); INSERT INTO marker VALUES ('synthetic')");
    assert.throws(() => store.destroy(), { code: "ERR_INVALID_STATE" });
  } finally { nextWriter.close(); }
  const reader = new DatabaseSync(path, { readOnly: true });
  try {
    assert.equal(reader.prepare("SELECT value FROM marker").get()?.value, "synthetic");
  } finally { reader.close(); }
});

test("an exclusive scale database creates a private WAL without requiring a shared-memory file", () => {
  const parent = createTempDir("memory-private-sqlite-modes-");
  const store = createScaleMemoryStore(resolveScaleConfig({ dataDir: parent, shardCount: 1, journalMode: "WAL", cacheSizeKiB: 128 }));
  try {
    for (const name of ["shard_0000.sqlite", "shard_0000.sqlite-wal"]) {
      assert.equal(statSync(join(parent, name)).mode & 0o777, 0o600, name);
    }
    // SQLite WAL §8: EXCLUSIVE before access keeps the WAL-index in process memory.
    assert.equal(existsSync(join(parent, "shard_0000.sqlite-shm")), false);
  } finally { store.destroy(); }
});

test("the actual SQLite backend opens a normal-lock WAL database with private live companions", () => {
  const parent = createTempDir("memory-private-sqlite-normal-wal-");
  const path = join(parent, "cold.sqlite");
  createSqliteStorage({ path }).close();
  // Existing file format is part of the public path API. Set up WAL through
  // the native driver, then reopen through the maintained backend itself.
  const fixture = new DatabaseSync(path);
  try { fixture.exec("PRAGMA journal_mode=WAL;"); } finally { fixture.close(); }
  const storage = createSqliteStorage({ path });
  try {
    assert.deepEqual(storage.load(), []);
    for (const suffix of ["", "-wal", "-shm"]) assert.equal(statSync(`${path}${suffix}`).mode & 0o777, 0o600, suffix);
  } finally { storage.close(); }
});

test("all default memory factories use owned children beneath the effective private root", () => {
  const parent = createTempDir("memory-private-default-factories-");
  withEnvironment({ TMPDIR: parent, TMP: parent, TEMP: parent }, () => {
    const shared = createStorage({ backend: "json", path: null });
    const unified = createUnifiedMemoryStore(resolveUnifiedConfig({ invertedIndexInitialCapacity: 8 }));
    const scale = createScaleMemoryStore(resolveScaleConfig({ shardCount: 1, cacheSizeKiB: 128 }));
    try {
      shared.flush([]);
      assert.equal(readdirSync(parent).length, 3);
      for (const child of readdirSync(parent)) assert.equal(statSync(join(parent, child)).mode & 0o777, 0o700);
    } finally { shared.close(); unified.destroy(); scale.destroy(); }
  });
});

test("read-only root opening still creates nothing", () => {
  const parent = createTempDir("memory-private-root-read-");
  const missing = join(parent, "missing");
  assert.throws(() => openPrivateStateRoot(HARNESS, missing), { code: "temporary_root_missing" });
  assert.deepEqual(readdirSync(parent), []);
});


test("the exported ContentStore admits before unlink/open and preserves native string round trips", () => {
  assert.throws(() => new ContentStore("/tmp/not-created-memory-private", 1), { code: "temporary_root_public" });
  const parent = createTempDir("memory-private-content-store-");
  const sentinel = join(parent, "sentinel");
  writeFileSync(sentinel, "synthetic sentinel", { mode: 0o600 });
  const alias = join(parent, "alias");
  symlinkSync(sentinel, alias);
  assert.throws(() => new ContentStore(alias, 1), { code: "private_storage_file_unsafe" });
  assert.equal(readFileSync(sentinel, "utf8"), "synthetic sentinel");
  assert.equal(lstatSync(alias).isSymbolicLink(), true);
  unlinkSync(alias);
  linkSync(sentinel, alias);
  assert.throws(() => new ContentStore(alias, 1), { code: "private_storage_file_unsafe" });
  assert.equal(readFileSync(sentinel, "utf8"), "synthetic sentinel");
  assert.equal(statSync(alias).nlink, 2);
  const path = join(parent, "content");
  const store = new ContentStore(path, 1);
  try {
    const content = "synthetic \u2603 \ud800\0";
    const id = store.add(content);
    store.flush();
    assert.equal(store.get(id), content);
    assert.equal(statSync(path).mode & 0o777, 0o600);
  } finally { store.destroy(); }
});


test("ContentStore destruction does not recreate an externally removed private parent", () => {
  const root = createTempDir("memory-private-content-cleanup-");
  const parent = join(root, "content");
  const store = new ContentStore(join(parent, "store"), 1);
  store.close();
  rmSync(parent, { recursive: true });
  store.destroy();
  assert.equal(existsSync(parent), false);
  assert.deepEqual(readdirSync(root), []);
});
