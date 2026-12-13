/** Real recorded calls in the SAME process as the normal API; no seed route. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { createOwnedTemporaryDirectory } from "../../../engine/src/filesystem/private-state.ts";
import { getMetricsSnapshot } from "../../../server/observability/metrics-bridge.ts";
import { executeToolCall } from "../../../server/tools/tool-executor.ts";
import { webConsoleInfo } from "../../../server/observability/debug-bridge.ts";

webConsoleInfo(`suggestions-fixture modules-ready elapsedMs=${performance.now().toFixed(0)}`);
const projectRoot = createOwnedTemporaryDirectory(tmpdir(), "suggestion-calls-");
writeFileSync(join(projectRoot, "observed.txt"), "A benign local file read for the metrics UI.\n");
getMetricsSnapshot(); // Install the canonical recorder before any execution.
webConsoleInfo(`suggestions-fixture recorder-ready elapsedMs=${performance.now().toFixed(0)}`);
for (const [path, expectedSuccess] of [
  ["observed.txt", true], ["observed.txt", true], ["observed.txt", true],
  ["missing-one.txt", false], ["missing-two.txt", false],
] as const) {
  const result = await executeToolCall("read_file", { path }, { projectRoot });
  if (result.success !== expectedSuccess) throw new Error("the benign metrics fixture did not produce its declared tool outcome");
}
const recorded = getMetricsSnapshot().entries.find((entry) => entry.key.module === "tool" && entry.key.function === "read_file");
if (recorded?.callCount !== 5 || recorded.errorCount !== 2) throw new Error("the canonical recorder did not retain the five actual tool outcomes");
webConsoleInfo(`suggestions-fixture calls-complete elapsedMs=${performance.now().toFixed(0)} calls=5 errors=2`);

// Dynamic import guarantees measurements precede readiness. The normal server
// owns auth, routes, test-DB refusal, listeners and shutdown, unchanged.
await import("../../../server/index.ts");
webConsoleInfo(`suggestions-fixture normal-server-imported elapsedMs=${performance.now().toFixed(0)}`);
