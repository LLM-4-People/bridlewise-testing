import { execFileSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";

/**
 * INVARIANT #74: on non-Linux platforms the config bootstrap must not crash —
 * it skips mount-point verification (returns an empty set) and emits a typed
 * warning (code "mountpoint_check_skipped_non_linux") instead. The
 * cross-device check (stats.dev) still runs on every platform.
 *
 * A fresh process owns the warning state, including when this test process
 * already bootstrapped on a non-Linux platform. The existing reproduction
 * shim loads the child's canonical config module before its test import:
 * the platform must still be read per call, and each non-Linux platform
 * warns once per process. A listener attached after that warning sees none.
 */

test("ConfigPlatform: non-Linux bootstrap emits a single typed mountpoint-skip warning", () => {
  const env = { ...process.env };
  // The child owns its preload and module graph; inherited preloads must not
  // bootstrap it before this fixture observes the first warning.
  delete env.NODE_OPTIONS;
  delete env.NODE_COMPILE_CACHE;
  execFileSync(process.execPath, [
    "--disable-sigusr1", "--experimental-strip-types",
    `--import=${new URL("../support/flake-shim-config-loaded-first.ts", import.meta.url).href}`,
    "--input-type=module", "--eval", `
      import assert from 'node:assert/strict';
      const { loadPinnedConfigSnapshot } = await import(${JSON.stringify(new URL("../../src/kernel/config.ts", import.meta.url).href)});
      const originalPlatform = Object.getOwnPropertyDescriptor(process, 'platform');
      assert.ok(originalPlatform);
      async function observeBootstraps(platform, times) {
        const warnings = [];
        const handler = warning => {
          if (warning.code === 'mountpoint_check_skipped_non_linux') warnings.push(warning.message);
        };
        process.on('warning', handler);
        try {
          Object.defineProperty(process, 'platform', { value: platform, configurable: true, writable: true });
          for (let i = 0; i < times; i++) {
            try { loadPinnedConfigSnapshot(); }
            catch (error) {
              assert.ok(error instanceof Error, 'non-Linux bootstrap must succeed or throw an Error');
            }
          }
          await new Promise(resolve => setImmediate(resolve));
          return warnings;
        } finally {
          process.removeListener('warning', handler);
          Object.defineProperty(process, 'platform', originalPlatform);
        }
      }
      for (const [platform, times] of [['darwin', 3], ['win32', 2]]) {
        const fresh = await observeBootstraps(platform, times);
        assert.equal(fresh.length, 1, platform + ': repeated first bootstraps warn once');
        assert.match(fresh[0], new RegExp(platform));
        const warm = await observeBootstraps(platform, times);
        assert.equal(warm.length, 0, platform + ': a later listener observes no repeated warning');
      }
    `,
  ], { cwd: fileURLToPath(new URL("../../", import.meta.url)), env, encoding: "utf8" });
});
