import { defineConfig } from "@playwright/test";
import normal from "./playwright.config.ts";
import { DEV_CLIENT_PORT } from "./shared/dev-ports.ts";

// Keep the normal runner, instrument, fresh test databases and real-server
// refusal. The ordinary source build runs BEFORE Playwright marks the checkout
// under test (see the cockpit README). Preview only reads that prepared output;
// a write-mode build must never run inside this browser process.
if (!Array.isArray(normal.webServer)) throw new Error("the normal browser configuration must declare its web and API servers");
if (normal.webServer.filter((server) => server.url?.endsWith("/api/health")).length !== 1) {
  throw new Error("the normal browser configuration must declare exactly one API health endpoint");
}

export default defineConfig({
  ...normal,
  // This real-auth scenario requires its own fresh API. Keep it out of the
  // default suite's reusable-server tree, as with the existing profile config.
  testMatch: "**/cockpit/improvement-suggestions.spec.ts",
  metadata: { ...normal.metadata, recordedSuggestionFixture: true },
  webServer: normal.webServer.map((server) => server.url?.endsWith("/api/health") ? {
    ...server,
    command: "node --experimental-strip-types tests/cockpit/e2e/improvement-suggestions-server.ts",
    reuseExistingServer: false,
  } : {
    ...server,
    command: `npm run preview -- --host 127.0.0.1 --port ${DEV_CLIENT_PORT} --strictPort`,
    reuseExistingServer: false,
  }),
});
