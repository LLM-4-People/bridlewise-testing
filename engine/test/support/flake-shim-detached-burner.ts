/**
 * harness flake reproduce --preload engine/test/support/flake-shim-detached-burner.ts
 * Delay only P1's detached child beyond the five-second stall window. Its 700 ms
 * of CPU work, the leader, the group sampler and all bounds remain unchanged.
 */
import { registerHooks } from "node:module";

registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    if (!url.endsWith("/test/process/bounded-run.test.ts")) return loaded;
    const source = typeof loaded.source === "string" ? loaded.source : new TextDecoder().decode(loaded.source);
    const target = "JSON.stringify(burn(700))";
    if (source.split(target).length !== 2) throw new Error("Expected exactly one P1 detached burner");
    const delayed = 'JSON.stringify("Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 7000); " + burn(700))';
    return { ...loaded, source: source.replace(target, delayed) };
  },
});
