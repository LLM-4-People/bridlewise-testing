/**
 * The observer's user units, as data only. Systemd supplies recurrence; the
 * service invokes the same one-shot Forge command as an interactive caller.
 * Nothing here writes units, starts a process, reads credentials or admits a
 * runtime/source. Those facts must be verified before activating the pair.
 */
import { isAbsolute, normalize } from "node:path";

import { z } from "zod";

import { describeSchemaIssues } from "../../kernel/errors.ts";
import { canonicalHash, canonicalJson, deepFreeze, isPositiveFinite, sha256HexSchema, type DeepReadonly } from "../../kernel/integrity.ts";
import { PRODUCT_NAME } from "../../kernel/product-identity.ts";
import { ForgeError } from "./codes.ts";
import type { ObservationSettings } from "./observation.ts";

const DIRECTIVE_CONTROL = /[\u0000-\u001f\u007f]/u;

/** Unit syntax needs an absolute lexical path, not a normalized substitute. */
const absolutePath = z.string().min(1).refine((value) =>
  isAbsolute(value) && normalize(value) === value && !DIRECTIVE_CONTROL.test(value));

const cadence: z.ZodType<ObservationSettings["cadenceMs"]> = z.number().refine(isPositiveFinite);

const bindingSchema = z.strictObject({
  cadenceMs: cadence,
  node: z.strictObject({ path: absolutePath, sha256: sha256HexSchema }),
  source: z.strictObject({
    cliPath: absolutePath,
    workingDirectory: absolutePath,
    identity: sha256HexSchema,
  }),
  configurationIdentity: sha256HexSchema,
  temporaryRoot: absolutePath,
  stateRoot: absolutePath,
});

/**
 * Identities bind the actual qualified artifacts, not self-attested booleans.
 * `source.identity` is the SHA-256 of the maintained source binding artifact;
 * Node's executable identity alone says nothing about source lifetime.
 *
 * Paths are syntax-checked here. Their physical identity, private directory
 * modes, safety-floor admission and retention remain their existing owners'
 * activation checks. `stateRoot` binds the configured store; it does not
 * introduce another environment override or select a second store.
 */
export type ObservationUnitBinding = DeepReadonly<z.infer<typeof bindingSchema>>;

export type ObservationUnit = Readonly<{ name: string; text: string }>;

export type ObservationUnits = Readonly<{
  binding: ObservationUnitBinding;
  bindingIdentity: string;
  service: ObservationUnit;
  timer: ObservationUnit;
}>;

function bindingOf(input: unknown): ObservationUnitBinding {
  const parsed = bindingSchema.safeParse(input);
  if (!parsed.success) {
    throw new ForgeError("forge_request_invalid", "The observation unit binding is invalid.", {
      issues: describeSchemaIssues(parsed.error.issues),
    });
  }
  return deepFreeze(parsed.data);
}

/**
 * Systemd's double-quoted value syntax, not shell quoting. Percent
 * specifiers expand even inside quotes. Environment=/WorkingDirectory=
 * do not perform ExecStart's dollar-variable expansion.
 */
function unitValue(value: string): string {
  return `"${value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\"").replaceAll("%", "%%")}"`;
}

/** ExecStart uses $$ for a literal dollar, in addition to unit quoting. */
function commandWord(value: string): string {
  return unitValue(value.replaceAll("$", () => "$$"));
}

/**
 * Render exactly one pair. This is not approval to install it. In particular,
 * the caller must verify the real source/runtime/configuration binding,
 * retain that maintained source while enabled, and admit private TMP/state
 * directories before activation. A disposable feature workspace is not a
 * maintained deployment merely because its Node executable was admitted.
 */
export function renderObservationUnits(input: unknown): ObservationUnits {
  const binding = bindingOf(input);
  const bindingIdentity = canonicalHash(binding);
  const basename = `${PRODUCT_NAME}-forge-observer`;
  const serviceName = `${basename}.service`;
  const timerName = `${basename}.timer`;
  const invocation = [
    binding.node.path,
    binding.source.cliPath,
    "harness", "forge", "observe", "--once",
  ].map(commandWord).join(" ");
  const header = `# Generated from the qualified observation binding; do not edit.\n# Binding SHA-256: ${bindingIdentity}\n`;
  const service = `${header}[Unit]\n` +
    `Description=${PRODUCT_NAME} read-only Forge observation\n\n` +
    "[Service]\n" +
    "Type=oneshot\n" +
    `WorkingDirectory=${unitValue(binding.source.workingDirectory)}\n` +
    `ExecStart=${invocation}\n` +
    `Environment=${unitValue(`TMPDIR=${binding.temporaryRoot}`)}\n` +
    "NoNewPrivileges=yes\n" +
    // Raw network text must not acquire a second, persistent journal sink.
    // Native exit status and the observer's typed durable attempts still
    // report failure; missing startup evidence remains unknown, never pass.
    "StandardOutput=null\n" +
    "StandardError=null\n";
  const timer = `${header}[Unit]\n` +
    `Description=${PRODUCT_NAME} read-only Forge observation cadence\n\n` +
    "[Timer]\n" +
    `Unit=${serviceName}\n` +
    "OnActiveSec=0\n" +
    `OnUnitInactiveSec=${String(binding.cadenceMs)}ms\n\n` +
    "[Install]\n" +
    "WantedBy=timers.target\n";
  return deepFreeze({
    binding,
    bindingIdentity,
    service: { name: serviceName, text: service },
    timer: { name: timerName, text: timer },
  });
}

/**
 * Exact binding drift, without reading or modifying a unit or its source.
 * The caller supplies newly verified facts; stale hashes are not admission.
 * Invalid or missing current facts refuse instead of comparing as equal.
 */
export function observationUnitDrift(rendered: unknown, current: unknown): readonly (keyof ObservationUnitBinding)[] {
  const expected = bindingOf(rendered);
  const actual = bindingOf(current);
  const fields = Object.keys(bindingSchema.shape) as (keyof ObservationUnitBinding)[];
  return deepFreeze(fields.filter((field) => canonicalJson(expected[field]) !== canonicalJson(actual[field])));
}
