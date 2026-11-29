import { engineRoot } from "../../engine/src/kernel/engine-root.ts";
import { HarnessError } from "../../engine/src/kernel/errors.ts";
import { withPrivateTemporary } from "../../engine/src/process/environment-projection.ts";

/** Report a boot configuration refusal once and exit with EX_CONFIG. */
export function refuseBootConfiguration(reason: string, report: (message: string) => void): never {
  report(`[bridlewise web] refusing to start: ${reason}`);
  process.exit(78);
}

/** Select the private parent before any service child can inherit the system default. */
export async function preparePrivateTemporaryEnvironment(): Promise<void> {
  const { resolvePrivateTemporaryRoot } = await import("../../engine/src/filesystem/temporary-root.ts");
  try {
    const root = resolvePrivateTemporaryRoot(engineRoot());
    Object.assign(process.env, withPrivateTemporary({}, root));
  } catch (error) {
    const reason = error instanceof HarnessError
      ? `${error.code} — ${error.message}`
      : "temporary_root_unavailable — check the temporary folder and its permissions";
    const { webConsoleError } = await import("../observability/debug-bridge.ts");
    refuseBootConfiguration(reason, webConsoleError);
  }
}
