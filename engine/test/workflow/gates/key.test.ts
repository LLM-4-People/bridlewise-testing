import assert from "node:assert/strict";
import test from "node:test";

import { canonicalHash, sha256 } from "../../../src/kernel/integrity.ts";
import { schemaId } from "../../../src/kernel/product-identity.ts";
import { gateKey, gateKeyDocument } from "../../../src/workflow/gates/key.ts";

const FILES: Readonly<Record<string, string>> = {
  ".nvmrc": "24.20.0\n",
  "package-lock.json": "web lock\n",
  "engine/package-lock.json": "engine lock\n",
  "engine/bridlewise.config.json": "pinned config\n",
};
const INPUT = {
  treeId: "1".repeat(40), catalogueVersion: schemaId("gate-catalogue", 1), catalogueDigest: sha256("catalogue"),
  read: (path: string) => FILES[path] ?? null, node: "v24.20.0", runnerImage: "local", runnerClass: "local-native",
  probes: { cpuModel: "measured fixture CPU", cgroupV2: true, landlock: false, userNamespaces: true, cpuCounters: true },
};

test("gate K retains the completed-verdict owner's document layout and canonical bytes", () => {
  const key = gateKeyDocument(INPUT);
  assert.deepEqual(key, {
    schemaVersion: schemaId("gate-key", 1), treeId: INPUT.treeId,
    catalogue: { version: INPUT.catalogueVersion, digest: INPUT.catalogueDigest },
    toolchain: { nodeVersionFile: sha256(FILES[".nvmrc"]!), node: INPUT.node, webLockfile: sha256(FILES["package-lock.json"]!), engineLockfile: sha256(FILES["engine/package-lock.json"]!), runnerImage: INPUT.runnerImage },
    config: sha256(FILES["engine/bridlewise.config.json"]!), runner: { class: INPUT.runnerClass, probes: INPUT.probes },
  });
  assert.equal(gateKey(key), canonicalHash(key));
  assert.ok(Object.isFrozen(key.runner.probes));
});

test("target inputs, catalogue, runtime and measured runner facts each change K", () => {
  const original = gateKey(gateKeyDocument(INPUT));
  for (const file of Object.keys(FILES)) {
    assert.notEqual(gateKey(gateKeyDocument({ ...INPUT, read: (path) => path === file ? `${FILES[path]}changed` : FILES[path] ?? null })), original, file);
    assert.throws(() => gateKeyDocument({ ...INPUT, read: (path) => path === file ? null : FILES[path] ?? null }), { code: "gate_key_input_missing" });
  }
  for (const changed of [
    { treeId: "2".repeat(40) }, { catalogueVersion: "another-catalogue/v1" }, { catalogueDigest: sha256("other catalogue") },
    { node: "v24.20.1" }, { runnerImage: "another local domain" }, { runnerClass: "another class" },
    ...Object.keys(INPUT.probes).map((field) => ({ probes: { ...INPUT.probes, [field]: field === "cpuModel" ? "another CPU" : !INPUT.probes[field as keyof typeof INPUT.probes] } })),
  ]) assert.notEqual(gateKey(gateKeyDocument({ ...INPUT, ...changed })), original, JSON.stringify(changed));
});

test("an incomplete or forged document never gets a reuse digest", () => {
  for (const changed of [{ treeId: "short" }, { catalogueDigest: "unknown" }, { catalogueVersion: "" }, { runnerClass: "" }, { runnerImage: "" }, { node: "" }]) {
    assert.throws(() => gateKeyDocument({ ...INPUT, ...changed }), { code: "gate_key_input_missing" });
  }
  assert.throws(() => gateKey({ ...gateKeyDocument(INPUT), extra: "unmodeled" } as ReturnType<typeof gateKeyDocument>), { code: "gate_key_invalid" });
});
