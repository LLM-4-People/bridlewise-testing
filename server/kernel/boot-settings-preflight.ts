/**
 * THE BOOT REFUSAL FOR AN UNREADABLE SETTINGS STORE — one typed line, not a stack.
 *
 * Imported after the process fault policy and before any module that reads the
 * settings at load (the redaction owner does, the debug bootstrap does). An
 * ES module's imports evaluate in order, so this is the earliest point the
 * server can resolve the settings snapshot. At boot there is no last good
 * snapshot to keep serving, so an unreadable or refused store
 * (`config_unreadable`) is a refusal to start: the operator reads one line naming the code and the file,
 * and the process exits with the configuration-error status (`EX_CONFIG`,
 * 78). The refusal itself was already logged, once, by the owner (the
 * always-on console sink). CFG rebinds this preflight to the database store
 * (specs/cfg-final.md CFG-6); it does not add a second one. A temp root
 * inside the safety floor is refused the same way (`temporary_root_kept_out`).
 */
import { webConsoleError } from "../observability/debug-bridge.ts";
import { bootRefusalMessage, EXIT_CONFIGURATION_ERROR, preparePrivateTemporaryEnvironment } from "./boot-temporary-environment.ts";
import { refreshSettingsSnapshot, CONFIG_UNREADABLE_CODE } from "./harness-config.ts";

const boot = refreshSettingsSnapshot();
if (boot.state === "unreadable" || boot.state === "refused") {
  // End synchronously before the server’s other module dependencies can read the refused settings.
  webConsoleError(bootRefusalMessage({ code: CONFIG_UNREADABLE_CODE, message: `fix or restore ${boot.path}, then start again` }));
  process.exit(EXIT_CONFIGURATION_ERROR);
}

const refusal = await preparePrivateTemporaryEnvironment();
if (refusal !== null) {
  webConsoleError(bootRefusalMessage(refusal));
  process.exit(EXIT_CONFIGURATION_ERROR);
}
