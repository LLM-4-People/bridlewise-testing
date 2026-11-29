import { engineRoot } from "../../engine/src/kernel/engine-root.ts";
import { HarnessError } from "../../engine/src/kernel/errors.ts";
import { withPrivateTemporary } from "../../engine/src/process/environment-projection.ts";

/** EX_CONFIG (sysexits.h) tells the operator the configuration needs correction. */
export const EXIT_CONFIGURATION_ERROR = 78;
type BootRefusal = Readonly<Pick<HarnessError, "code" | "message">>;

export function bootRefusalMessage({ code, message }: BootRefusal): string {
  return `[bridlewise web] refusing to start: ${code} — ${message}`;
}

/** Select the private parent before any service child can inherit the system default. */
export async function preparePrivateTemporaryEnvironment(): Promise<BootRefusal | null> {
  const { resolvePrivateTemporaryRoot } = await import("../../engine/src/filesystem/temporary-root.ts");
  try {
    const root = resolvePrivateTemporaryRoot(engineRoot());
    Object.assign(process.env, withPrivateTemporary({}, root));
    return null;
  } catch (error) {
    return error instanceof HarnessError
      ? error
      : { code: "temporary_root_unavailable", message: "check the temporary folder and its permissions" };
  }
}
