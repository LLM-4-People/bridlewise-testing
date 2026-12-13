/**
 * The gate key document from the existing completed-verdict reuse owner
 * (PR #194, cff7254e12517fb53741fc9a81d6230bd961f7a1). Its JSON layout and
 * canonical digest are shared by local acquisition and hosted verdicts.
 *
 * Catalogue version and runner class are explicit here: the caller owns its
 * catalogue, and a local execution must never inherit a hosted runner label.
 * Equality of K alone does not establish local execution equivalence or an
 * attested successful verdict.
 */
import { z } from "zod";

import { InputError } from "../../kernel/errors.ts";
import { canonicalHash, deepFreeze, SHA256_HEX_REGEX, sha256 } from "../../kernel/integrity.ts";
import { schemaId } from "../../kernel/product-identity.ts";

const GATE_KEY_SCHEMA = schemaId("gate-key", 1);
const DIGEST = z.string().regex(SHA256_HEX_REGEX);
const NONEMPTY = z.string().min(1);
const KEY_DOCUMENT = z.object({
  schemaVersion: z.literal(GATE_KEY_SCHEMA),
  treeId: z.string().regex(/^[0-9a-f]{40}$/u),
  catalogue: z.object({ version: NONEMPTY, digest: DIGEST }).strict(),
  toolchain: z.object({ nodeVersionFile: DIGEST, node: NONEMPTY, webLockfile: DIGEST, engineLockfile: DIGEST, runnerImage: NONEMPTY }).strict(),
  config: DIGEST,
  runner: z.object({
    class: NONEMPTY,
    probes: z.object({ cpuModel: NONEMPTY, cgroupV2: z.boolean(), landlock: z.boolean(), userNamespaces: z.boolean(), cpuCounters: z.boolean() }).strict(),
  }).strict(),
}).strict();

export type GateKeyDocument = Readonly<z.output<typeof KEY_DOCUMENT>>;
export type RunnerProbes = GateKeyDocument["runner"]["probes"];

/** A checkout file, or the exact blob from a target tree. Missing is refused. */
export type TreeFileReader = (path: string) => string | Buffer | null;

const KEY_INPUT_FILES = deepFreeze({
  nodeVersionFile: ".nvmrc",
  webLockfile: "package-lock.json",
  engineLockfile: "engine/package-lock.json",
  config: "engine/bridlewise.config.json",
} as const);

function digestOf(read: TreeFileReader, path: string): string {
  const bytes = read(path);
  if (bytes === null) throw new InputError(`the key input ${path} is absent from the tree`, "gate_key_input_missing");
  return sha256(bytes);
}

export function gateKeyDocument(inputs: Readonly<{
  treeId: string;
  catalogueVersion: string;
  catalogueDigest: string;
  read: TreeFileReader;
  node: string;
  runnerImage: string;
  runnerClass: string;
  probes: RunnerProbes;
}>): GateKeyDocument {
  const document = {
    schemaVersion: GATE_KEY_SCHEMA,
    treeId: inputs.treeId,
    catalogue: { version: inputs.catalogueVersion, digest: inputs.catalogueDigest },
    toolchain: {
      nodeVersionFile: digestOf(inputs.read, KEY_INPUT_FILES.nodeVersionFile),
      node: inputs.node,
      webLockfile: digestOf(inputs.read, KEY_INPUT_FILES.webLockfile),
      engineLockfile: digestOf(inputs.read, KEY_INPUT_FILES.engineLockfile),
      runnerImage: inputs.runnerImage,
    },
    config: digestOf(inputs.read, KEY_INPUT_FILES.config),
    runner: { class: inputs.runnerClass, probes: inputs.probes },
  };
  const checked = KEY_DOCUMENT.safeParse(document);
  if (!checked.success) throw new InputError("incomplete gate key inputs", "gate_key_input_missing");
  return deepFreeze(checked.data);
}

/** K is the hash of the original document, with no second serialization. */
export function gateKey(document: GateKeyDocument): string {
  if (!KEY_DOCUMENT.safeParse(document).success) throw new InputError("invalid gate key document", "gate_key_invalid");
  return canonicalHash(document);
}
