import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { Script } from "node:vm";
import { JSDOM } from "jsdom";

import { buildStatus } from "../../scripts/floor/status.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const page = readFileSync(new URL("../../docs/floor/status.md", import.meta.url), "utf8");
const script = new Script(readFileSync(new URL("../../docs/assets/floor/floor.js", import.meta.url), "utf8"));

test("the floor keeps the same timestamp precision at a whole second", async () => {
  const snapshot = await buildStatus({ root, offline: true, now: new Date("2026-01-01T00:00:00.123Z") });
  snapshot.github.checkedAt = "2026-01-01T00:00:00.000Z";

  const { window } = new JSDOM(page);
  try {
    const { document } = window;
    const fetch = async () => ({ ok: true, json: async () => snapshot });
    script.runInNewContext({ document, fetch, AbortController, setTimeout, clearTimeout, URL });
    await new Promise(setImmediate);
    assert.equal(document.querySelector('[data-status-state="ready"]').hidden, false);
    assert.equal(document.querySelector("[data-status-generated]").textContent, "2026-01-01 00:00:00.123Z");
    assert.equal(document.querySelector("[data-status-github-checked]").textContent, "2026-01-01 00:00:00.000Z");
  } finally {
    window.close();
  }
});
