/** Real auth → Instruments → real recorder/analyzer detail, desktop and phone. */
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { expect, test as base } from "@playwright/test";
import type { SelfImprovementSuggestions } from "../../shared/wire-types.ts";
import { devApiPortFromEnv } from "../../shared/dev-ports.ts";
import { PRIVATE_STATE_FILE_MODE } from "../../engine/src/filesystem/private-state.ts";

// Auth input must never enter a normal retry trace. A plain override is a
// supported worker fixture pool; the other cockpit specs keep their policy.
const test = base.extend({ trace: "off" });
test.describe.configure({ retries: 0 });

test("read recorded observations and suggested action from Instruments", async ({ page }, testInfo) => {
  let pageErrorCount = 0;
  const statuses: { origin: string; path: string; status: number }[] = [];
  const bootPaths = new Set(["/", "/src/main.ts", "/src/cockpit/main.ts", "/api/auth/status", "/api/schema/ui"]);
  page.on("pageerror", () => { pageErrorCount += 1; });
  page.on("response", (response) => {
    const url = new URL(response.url());
    if (statuses.length < 16 && bootPaths.has(url.pathname)) statuses.push({ origin: url.origin, path: url.pathname, status: response.status() });
  });
  let navigationStatus: number | null = null;
  let origins: { vite: string; api: string } | null = null;
  try {
    const health = await page.request.get("/api/health");
    expect((await health.json()).database).toBe("test");
    const apiHealth = await page.request.get(`http://127.0.0.1:${devApiPortFromEnv(process.env)}/api/health`);
    expect((await apiHealth.json()).database).toBe("test");
    const baseURL = testInfo.project.use.baseURL;
    if (typeof baseURL !== "string") throw new Error("the normal browser configuration must declare its base URL");
    expect(new URL(health.url()).origin).toBe(new URL(baseURL).origin);
    origins = { vite: new URL(health.url()).origin, api: new URL(apiHealth.url()).origin };
    const auth = await page.request.post("/api/auth/register", {
      headers: { "x-requested-with": "1" },
      data: { username: "suggestion-reader", password: randomUUID() },
    });
    expect(auth.ok()).toBe(true);
    const measured = await page.request.get("/api/metrics/self-improving");
    expect(measured.ok()).toBe(true);
    const expected = await measured.json() as SelfImprovementSuggestions;
    expect(expected.count).toBe(expected.suggestions.length);
    expect(testInfo.config.metadata.recordedSuggestionFixture).toBe(true);
    expect(expected.suggestions.some((item) => /read_file.*40\.0% error rate \(2\/5\)/.test(item.signal))).toBe(true);

    let detailRequests = 0;
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === "/api/metrics/self-improving") detailRequests += 1;
    });
    navigationStatus = (await page.goto("/"))?.status() ?? null;
    expect(navigationStatus).toBe(200);
    // The shell exists during registration. The real working surface reveals
    // onto Switch in one coordinated frame; choose a room only after that.
    await expect(page.locator('.cockpit[data-revealed="true"][data-authed="true"]')).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole("region", { name: "switch room", exact: true })).toBeVisible();

    for (const viewport of [{ width: 1280, height: 800 }, { width: 390, height: 844 }]) {
      await page.setViewportSize(viewport);
      // Use the desktop chord and the phone's discoverable Rooms entry, then
      // native keyboard activation. No route mocks or direct component mount.
      if (viewport.width === 390) {
        await page.getByRole("button", { name: "Rooms", exact: true }).click();
        await page.getByRole("tab", { name: "Instruments", exact: true }).click();
      } else {
        await page.keyboard.press("Control+'");
      }
      const cell = page.locator('[data-signal="performance.selfImprovingSuggestions"]');
      const read = cell.getByRole("button", { name: "Read suggestions", exact: true });
      await expect(read).toBeVisible();
      const before = detailRequests;
      await read.focus();
      await page.keyboard.press("Enter");
      const detail = page.getByRole("region", { name: "Self-improving suggestions", exact: true });
      if (expected.suggestions.length === 0) {
        await expect(detail).toContainText("No suggestions in the current measurements");
      } else {
        for (const item of expected.suggestions) {
          await expect(detail.getByRole("heading", { name: item.signal, exact: true })).toBeVisible();
          await expect(detail).toContainText(item.suggestion);
        }
      }
      await expect(detail).toContainText("Recorded calls on this server, across projects and chats");
      await expect(detail).toContainText("nothing runs automatically");
      expect(detailRequests).toBe(before + 1);
      await expect(detail.getByRole("heading", { name: "Self-improving suggestions", exact: true })).toBeFocused();
      expect(await detail.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
      const screenshotPath = testInfo.outputPath(`suggestions-${viewport.width}.png`);
      await detail.screenshot({ path: screenshotPath });
      await testInfo.attach(`suggestions-${viewport.width}`, { path: screenshotPath, contentType: "image/png" });
      await page.keyboard.press("Escape");
      await expect(detail).toHaveCount(0);
      await expect(read).toBeFocused();
      await page.keyboard.press("Escape"); // close the existing room
    }
    expect(detailRequests).toBe(2); // Opening Instruments alone never reads the detail.
    expect(pageErrorCount).toBe(0);
  } finally {
    // Status and visible landing state only: no auth values, cookies, request
    // bodies, response payloads, console dump or full-page text. The existing
    // trace-off pool still excludes the credential-bearing register request.
    const landing = await page.evaluate(() => ({
      revealed: document.querySelector(".cockpit")?.getAttribute("data-revealed") ?? null,
      authenticated: document.querySelector(".cockpit")?.getAttribute("data-authed") ?? null,
      rooms: Array.from(document.querySelectorAll<HTMLElement>('[role="region"][aria-label$=" room"]'))
        .filter((element) => element.checkVisibility()).map((element) => element.getAttribute("aria-label")),
    })).catch(() => null);
    const diagnosticPath = testInfo.outputPath("boot-status.json");
    await writeFile(diagnosticPath, JSON.stringify({ origins, navigationStatus, landing, pageErrorCount, statuses }), { mode: PRIVATE_STATE_FILE_MODE });
    await testInfo.attach("boot-status", { path: diagnosticPath, contentType: "application/json" });
  }
});
