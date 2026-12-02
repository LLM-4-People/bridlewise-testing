/**
 * ONE-REVEAL law, real browser (DESIGN-COCKPIT-V2 §10.3) — the Playwright
 * half of the cockpit-boot-owner guard (jsdom half:
 * tests/cockpit/cockpit-boot-owner.test.ts).
 *
 * Asserts, in a real layout engine:
 *   1. the static shell matches its declared token geometry on first render
 *      and renders fast;
 *   2. after the reveal frame: ZERO layout-shift entries and ZERO DOM
 *      mutations over an idle window;
 *   3. the harness itself catches an injected late mount (mutation test —
 *      a weakened observer goes red here).
 *
 * The layout guards use route fixtures. The final symbol interaction uses
 * the real API, its runner-owned test database and a disposable project to
 * cover the index, ranking and Editor path independently of those fixtures.
 */
import { expect, test, type Page } from "@playwright/test";
import { cpSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createOwnedTemporaryDirectory, ensurePrivateStateDirectory, removeOwnedTemporaryDirectory } from "../../../engine/src/filesystem/private-state.ts";
import { temporaryRootKeepOutRefusal } from "../../../engine/src/filesystem/temporary-root.ts";
import { userCacheFolder } from "../../../engine/src/filesystem/user-folders.ts";
import { PRODUCT_NAME } from "../../../engine/src/kernel/product-identity.ts";
import { packSpectrum } from "../../../server/blocks/spectrum.ts";
import { CSRF_CUSTOM_HEADER } from "../../../shared/constants.ts";
import { MICRO_SWEEP_BINS } from "../../../src/cockpit/rooms/switch-config.ts";

const COCKPIT_URL = "/";
const IDLE_WINDOW_MS = 700;
// Real login requests must never enter a retry trace; fixture tests retain theirs.
const authenticatedTest = test.extend({ trace: "off" });

async function mockWarmSignedInApi(page: Page): Promise<void> {
  await page.route("**/api/**", async (route) => {
    const url = route.request().url();
    const json = (body: unknown) =>
      route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify(body) });
    if (url.includes("/api/health")) return json({ status: "ok", harnessReady: false });
    if (url.includes("/api/auth/status"))
      return json({ setupRequired: false, authenticated: true, username: "ada", isAdmin: true });
    if (url.includes("/api/schema/ui")) return json({ menus: [], panels: [], widgets: [] });
    if (url.includes("/api/projects")) return json([]);
    return json({});
  });
}

/** Start recording layout shifts + DOM mutations under the cockpit root. */
async function armStillnessProbes(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as {
      __shifts: number;
      __mutations: number;
      __mo?: MutationObserver;
    };
    w.__shifts = 0;
    w.__mutations = 0;
    new PerformanceObserver((list) => {
      for (const entry of list.getEntries() as PerformanceEntry[]) {
        const e = entry as unknown as { value: number; hadRecentInput: boolean };
        if (!e.hadRecentInput && e.value > 0) w.__shifts += 1;
      }
    }).observe({ type: "layout-shift", buffered: false });
    const root = document.querySelector(".cockpit");
    if (root !== null) {
      w.__mo = new MutationObserver((batch) => {
        w.__mutations += batch.length;
      });
      w.__mo.observe(root, { subtree: true, childList: true, attributes: true, characterData: true });
    }
  });
}

async function readStillnessProbes(page: Page): Promise<{ shifts: number; mutations: number }> {
  return page.evaluate(() => {
    const w = window as unknown as { __shifts: number; __mutations: number };
    return { shifts: w.__shifts, mutations: w.__mutations };
  });
}

test.describe("cockpit-boot-owner (browser)", () => {
  test("static shell at exact final geometry, before any data", async ({ page }) => {
    await page.goto(COCKPIT_URL);
    const horizon = page.locator(".horizon");
    await expect(horizon).toBeVisible();
    // Resolve the token with the CSS engine, including rem/calc, instead of
    // copying its current value. This absolute hidden probe participates in no
    // layout and is removed before measuring the component or arming stillness.
    const declaredHorizonHeight = await horizon.evaluate((element) => {
      const probe = document.createElement("div");
      probe.style.cssText = "position: absolute; visibility: hidden; height: var(--horizon-h)";
      element.append(probe);
      const height = probe.getBoundingClientRect().height;
      probe.remove();
      return height;
    });
    expect(declaredHorizonHeight).toBeGreaterThan(0);
    expect((await horizon.boundingBox())?.height).toBe(declaredHorizonHeight);
    // Signed-out first paint is identity + registration. Desk, composer,
    // sweep and the room rail wait for authed.
    await expect(page.locator(".desk")).toHaveCount(0);
    await expect(page.locator(".sweep-outlet")).toHaveCount(0);
    await expect(page.locator(".rail")).toHaveCount(0);
    await expect(page.locator(".side-rail")).toHaveCount(0);
    const viewport = page.viewportSize();
    const flow = await page.locator(".flow-region").boundingBox();
    expect(flow).not.toBeNull();
    if (viewport !== null && flow !== null) {
      expect(Math.round(flow.height)).toBe(Math.round(viewport.height - declaredHorizonHeight));
    }
  });

  test("signed-out boot: real probes print measured lines, then holds still at the passphrase", async ({ page }) => {
    // UNMOCKED — the running dev server answers; the session line is the
    // server's real answer and the ms are real measurements.
    await page.goto(COCKPIT_URL);
    await expect(page.locator(".gate, .line[data-state='failed']").first()).toBeVisible({ timeout: 10_000 });
    const msTexts = await page.locator(".line .ms").allTextContents();
    expect(msTexts.length).toBeGreaterThan(0);
    for (const t of msTexts) expect(t).toMatch(/^\d+ms$/);
    // Settled at the gate: an idle window must be still (typing buffers,
    // nothing self-mounts while waiting for the passphrase).
    await armStillnessProbes(page);
    await page.waitForTimeout(IDLE_WINDOW_MS);
    const probes = await readStillnessProbes(page);
    expect(probes.mutations).toBe(0);
    expect(probes.shifts).toBe(0);
  });

  test("GUARD: zero layout shifts and zero late mounts after the reveal", async ({ page }) => {
    await mockWarmSignedInApi(page);
    await page.goto(COCKPIT_URL);
    await expect(page.locator(".cockpit[data-revealed='true']")).toBeVisible({ timeout: 10_000 });
    // Allow the reveal frame itself to finish painting — it IS the one
    // coordinated frame (§10.2 step 4); the law binds what comes after.
    await page.waitForTimeout(120);
    await armStillnessProbes(page);
    await page.waitForTimeout(IDLE_WINDOW_MS);
    const probes = await readStillnessProbes(page);
    expect(probes.mutations, "late DOM mounts after the reveal").toBe(0);
    expect(probes.shifts, "layout shifts after the reveal").toBe(0);
  });

  test("mutation: the stillness harness catches an injected late mount", async ({ page }) => {
    await mockWarmSignedInApi(page);
    await page.goto(COCKPIT_URL);
    await expect(page.locator(".cockpit[data-revealed='true']")).toBeVisible({ timeout: 10_000 });
    await page.waitForTimeout(120);
    await armStillnessProbes(page);
    await page.evaluate(() => {
      const rogue = document.createElement("div");
      rogue.textContent = "late tile";
      document.querySelector(".flow-outlet")?.appendChild(rogue);
    });
    await page.waitForTimeout(200);
    const probes = await readStillnessProbes(page);
    expect(probes.mutations).toBeGreaterThan(0);
  });

  test("keyboard grammar is honest: a chord answers observably, never silence", async ({ page }) => {
    // This used to assert the "not built yet" hint on ⌘J, when the Switch
    // did not exist. Every declared chord now has a door (the RoomId union
    // is exactly the rooms that exist), so the unbuilt state has left the
    // tree — the hint path is still driven in jsdom
    // (tests/cockpit/cockpit-keyboard-grammar.test.ts). What e2e can honestly
    // pin is the other half of the same law: a chord ANSWERS — ⌘J puts the
    // switch room on screen.
    await mockWarmSignedInApi(page);
    await page.goto(COCKPIT_URL);
    await expect(page.locator(".cockpit[data-revealed='true']")).toBeVisible({ timeout: 10_000 });
    // The landing surface is the project room — already on screen at reveal.
    await expect(
      page.locator('section.room[data-room-active="true"][aria-label="switch room"]'),
    ).toBeVisible({ timeout: 5000 });
    // ⌘J toggles it closed (the Switch claims the chord while it is open).
    await page.keyboard.press("ControlOrMeta+j");
    await expect(
      page.locator('section.room[data-room-active="true"][aria-label="switch room"]'),
    ).toBeHidden({ timeout: 5000 });
  });

  test("native symbol question keeps ranked actions usable in the flow and scope", async ({ page }) => {
    // Route-stubbed transport and real components; this does not exercise the index.
    const stamp = "2026-11-30T00:00:00Z";
    const project = { id: "symbol-browser-project", name: "Symbol browser fixture", path: "/fixtures/symbol-browser-project", createdAt: stamp, updatedAt: stamp, folder: "present" };
    const chat = { id: "symbol-browser-chat", projectId: project.id, title: "Symbol browser conversation", createdAt: stamp, updatedAt: stamp, modelId: null, pinned: false };
    const query = "request projection handler";
    const asOf = Date.now() - 60 * 60 * 1000;
    // The returned rank deliberately differs from alphabetical order.
    const matches = [
      { name: "zebraRequestProjectionWithCompleteMeaningfulFinalCharacters", filePath: "src/request-routing/zebra-request-projection-with-complete-meaningful-final-characters.ts", line: 11 },
      { name: "alphaRequestHandlerWithCompleteMeaningfulFinalCharacters", filePath: "src/request-routing/alpha-request-handler-with-complete-meaningful-final-characters.ts", line: 37 },
    ];
    const labels = matches.map((match) => `open ${match.name} — ${match.filePath}:${match.line}`);
    const selected = matches[1]!;
    const absolutePath = `${project.path}/${selected.filePath}`;
    const content = `export function ${selected.name}(request: unknown) { return request; }\n`;
    const searches: { path: string | null; q: string | null }[] = [];
    const fileReads: { path: string | null; root: string | null; what: string | null }[] = [];

    await mockWarmSignedInApi(page);
    await page.route("**/api/projects", (route) => route.fulfill({ json: [project] }));
    await page.route(`**/api/projects/${project.id}`, (route) => route.fulfill({ json: project }));
    await page.route(`**/api/projects/${project.id}/chats`, (route) => route.fulfill({ json: [chat] }));
    await page.route(`**/api/chats/${chat.id}`, (route) => route.fulfill({ json: chat }));
    await page.route(`**/api/chats/${chat.id}/history`, (route) => route.fulfill({ json: {
      chat, messages: [], toolCalls: [], metricsSnapshots: [], timelineRefs: [],
      page: { limit: 100, returned: 0, hasOlder: false, olderCursor: null, messageCount: 0, endedBy: "beginning" },
    } }));
    await page.route("**/api/b/sweep.spectrum?*", (route) => route.fulfill({ json: {
      data: packSpectrum({
        events: 0, unbinnable: 0, t0: null, t1: null,
        binMs: 0, bins: MICRO_SWEEP_BINS,
        eventTypeBins: {}, errorBins: [],
      }),
      meta: { etag: "symbol-browser-empty-spectrum", asOf },
    } }));
    await page.route("**/api/b/code.search?*", (route) => {
      const params = new URL(route.request().url()).searchParams;
      searches.push({ path: params.get("path"), q: params.get("q") });
      return route.fulfill({ json: {
        data: {
          results: matches.map((match, index) => ({
            symbol: { name: match.name, kind: "function", visibility: "exported", location: { filePath: match.filePath, line: match.line, column: 1 }, exported: true, async: false, generator: false, parameterCount: 1, modifiers: [] },
            filePath: match.filePath, score: 2 - index, matchedFields: ["name"],
          })),
          queryClass: "specific", biasDetected: false, sealFired: false, bm25Weight: 0.7, fuzzyWeight: 0.3,
        },
        meta: { etag: "symbol-browser-ranked-results", asOf },
      } });
    });
    await page.route("**/api/filesystem/tree?*", (route) => route.fulfill({ json: { root: project.path, entryCount: 0, entries: [] } }));
    await page.route("**/api/editor/read?*", (route) => {
      const params = new URL(route.request().url()).searchParams;
      const what = params.get("what");
      fileReads.push({ path: params.get("path"), root: params.get("root"), what });
      return route.fulfill({ json: what === "probe"
        ? { abs: absolutePath, relativePath: selected.filePath, kind: "file", size: content.length, text: true, binaryReason: null, mediaType: null, language: "typescript", maxReadBytes: 1 << 20, maxEditBytes: 10 << 20 }
        : { path: absolutePath, relativePath: selected.filePath, content, size: content.length, lineCount: 2, language: "typescript", truncated: false },
      });
    });

    await page.setViewportSize({ width: 1440, height: 900 });
    await page.goto(COCKPIT_URL);
    await expect(page.locator(".cockpit[data-revealed='true']")).toBeVisible();
    const switchRoom = page.locator('section.room[data-room-active="true"][aria-label="switch room"]');
    await switchRoom.getByRole("button", { name: `${chat.title} · resume`, exact: true }).click();
    await expect(switchRoom).toBeHidden();
    await expect(page.locator(".flow .stated")).toContainText("nothing recorded in this conversation yet");

    const composer = page.getByRole("textbox", { name: "composer", exact: true });
    await composer.fill(`? symbols ${query}`);
    await composer.press("Enter");
    const finding = page.locator(".flow .beat.kind-finding");
    await expect(finding).toHaveCount(1);
    await expect(finding.locator(".sentence")).toContainText(`2 indexed matches returned for “${query}” — first: ${matches[0]!.name}`);
    await expect(composer).toHaveValue("");
    expect(searches).toEqual([{ path: project.path, q: query }]);
    await expect(finding.locator('[data-verb-id^="code.search.open/"]')).toHaveText(labels);

    for (const width of [1440, 390]) {
      await page.setViewportSize({ width, height: 900 });
      await finding.locator('[data-verb-id="code.search.open/0"]').focus();
      await page.screenshot({ path: test.info().outputPath(`symbols-finding-${width}.png`) });
      await expect.poll(() => finding.evaluate((root) => {
        const row = root.querySelector<HTMLElement>(".options")!;
        const bounds = row.getBoundingClientRect();
        const offenders = [...row.querySelectorAll<HTMLButtonElement>("button")].filter((button) => {
          const rect = button.getBoundingClientRect();
          return rect.left < bounds.left - 1 || rect.right > bounds.right + 1 ||
            button.scrollWidth > button.clientWidth + 1 || rect.width < 24 || rect.height < 24;
        }).map((button) => button.getAttribute("data-verb-id"));
        if (root.scrollWidth > root.clientWidth + 1) offenders.push("finding overflow");
        if (document.documentElement.scrollWidth > document.documentElement.clientWidth) offenders.push("page overflow");
        return offenders;
      }), `flow actions fit at ${width}px`).toEqual([]);

      await finding.locator('[data-verb-id="flow.scope/open"]').click();
      const scope = page.locator('aside.scope[aria-label="scope — something the computer worked out"]');
      await expect(scope).toBeVisible();
      const scopedFinding = scope.locator(".beat-scope [data-finding]");
      await expect(scopedFinding.locator('[data-verb-id^="code.search.open/"]')).toHaveText(labels);
      await scopedFinding.locator('[data-verb-id="finding.derivation"]').click();
      await expect(scopedFinding.locator(".method")).toContainText("specific-query ranking and kept its returned order");
      await expect(scopedFinding.locator(".derivation li")).toHaveText("indexed symbol matches returned — 2 (code.search)");
      await expect(scopedFinding.locator(".asof")).toHaveText("oldest input 1h ago");
      await page.screenshot({ path: test.info().outputPath(`symbols-scope-how-${width}.png`) });
      await expect.poll(() => scope.evaluate((root) => {
        const bounds = root.getBoundingClientRect();
        return [root, ...root.querySelectorAll<HTMLElement>(".body, [data-finding], .verbs, .derivation, button")]
          .filter((element) => {
            const rect = element.getBoundingClientRect();
            return rect.left < bounds.left - 1 || rect.right > bounds.right + 1 ||
              element.scrollWidth > element.clientWidth + 1 ||
              (element.tagName === "BUTTON" && (rect.width < 24 || rect.height < 24));
          }).map((element) => element.getAttribute("data-verb-id") ?? element.className);
      }), `scope content and long action labels fit at ${width}px`).toEqual([]);
      // Containment alone allowed a phone's answer to become a character
      // column. This two-result answer must keep its context, both actions,
      // and the opened explanation's provenance in view together.
      await expect.poll(() => scope.evaluate((root) => {
        const viewport = root.querySelector<HTMLElement>(":scope > .body")!.getBoundingClientRect();
        const inView = (element: HTMLElement): boolean => {
          const bounds = element.getBoundingClientRect();
          return bounds.top >= viewport.top - 1 && bounds.bottom <= viewport.bottom + 1;
        };
        return {
          context: inView(root.querySelector<HTMLElement>(".beat-scope .what")!),
          actions: [...root.querySelectorAll<HTMLElement>('[data-finding] [data-verb-id^="code.search.open/"]')].every(inView),
          provenance: inView(root.querySelector<HTMLElement>("[data-finding] .asof")!),
        };
      }), `opened answer, actions and provenance remain in view at ${width}px`).toEqual({
        context: true, actions: true, provenance: true,
      });
      await scope.locator('[data-verb-id="scope.close"]').click();
      await expect(scope).toHaveCount(0);
    }

    await page.setViewportSize({ width: 1440, height: 900 });
    const openSecond = finding.locator('[data-verb-id="code.search.open/1"]');
    await openSecond.focus();
    await expect(openSecond).toBeFocused();
    // Regression arm: Flow's old ancestor key handler prevented this native click.
    await page.keyboard.press("Enter");
    const editor = page.locator('section.room[data-room-active="true"][aria-label="editor room"]');
    await expect(editor).toBeVisible();
    await expect(editor.getByRole("region", { name: "the file", exact: true }).locator(".path")).toHaveText(selected.filePath);
    await expect(editor.locator(".code-block code")).toContainText(`export function ${selected.name}(request: unknown) { return request; }`);
    expect(fileReads).toEqual([
      { path: absolutePath, root: project.path, what: "probe" },
      { path: absolutePath, root: project.path, what: null },
    ]);
  });

  authenticatedTest("a real indexed symbol question opens the matching project file", async ({ page }) => {
    // No route fixtures: every response comes from this run's real server.
    const health = await page.request.get("/api/health");
    expect(health.status()).toBe(200);
    expect((await health.json()).database).toBe("test");
    const headers = { [CSRF_CUSTOM_HEADER]: "1" };
    const username = process.env.HARNESS_WEB_AUTH_USERNAME;
    const password = process.env.HARNESS_WEB_AUTH_PASSWORD;
    if (username === undefined || password === undefined) throw new Error("the browser runner's ephemeral auth seed is absent");
    const login = await page.request.post("/api/auth/login", {
      headers,
      data: { username, password },
    });
    expect(login.status()).toBe(200);

    const scratchParent = join(userCacheFolder(), `${PRODUCT_NAME}-tmp`, "browser-symbol-projects");
    expect(temporaryRootKeepOutRefusal(fileURLToPath(new URL("../../../engine/", import.meta.url)), scratchParent)).toBeUndefined();
    const projectPath = createOwnedTemporaryDirectory(ensurePrivateStateDirectory(scratchParent), "project-");
    let projectId: string | undefined;
    try {
      cpSync(fileURLToPath(new URL("../../../engine/test/fixtures/eval-projects/ts-utils/", import.meta.url)), projectPath, { recursive: true });
      const created = await page.request.post("/api/projects", {
        headers, data: { name: "Indexed symbol example", path: projectPath },
      });
      expect(created.status()).toBe(201);
      const project = await created.json() as { id: string };
      projectId = project.id;
      const conversation = await page.request.post(`/api/projects/${project.id}/chats`, {
        headers, data: { title: "Find an indexed symbol" },
      });
      expect(conversation.status()).toBe(201);

      const query = "clamp";
      const searchPath = `/api/b/code.search?${new URLSearchParams({ path: projectPath, q: query })}`;
      await expect.poll(async () => (await page.request.get(searchPath)).status(), {
        message: "the disposable project's real index becomes ready",
      }).toBe(200);

      await page.setViewportSize({ width: 1440, height: 900 });
      await page.goto(COCKPIT_URL);
      const switchRoom = page.locator('section.room[data-room-active="true"][aria-label="switch room"]');
      await switchRoom.getByRole("button", { name: "Find an indexed symbol · resume", exact: true }).click();
      await expect(switchRoom).toBeHidden();
      const composer = page.getByRole("textbox", { name: "composer", exact: true });
      await composer.fill(`? symbols ${query}`);
      const answered = page.waitForResponse((response) => {
        const url = new URL(response.url());
        return url.pathname === "/api/b/code.search" && url.searchParams.get("path") === projectPath && url.searchParams.get("q") === query;
      });
      await composer.press("Enter");
      const searchResponse = await answered;
      expect(searchResponse.status()).toBe(200);
      const { data } = await searchResponse.json() as { data: { results: { filePath: string; symbol: { name: string; location: { line: number } } }[] } };
      expect(data.results.length).toBeGreaterThan(0);
      const selectedIndex = data.results.findIndex((result) => result.symbol.name === "clamp");
      expect(selectedIndex).toBeGreaterThanOrEqual(0);
      const selected = data.results[selectedIndex]!;
      expect(selected.filePath).toBe("src/utils.ts");
      const finding = page.locator(".flow .beat.kind-finding");
      const actions = finding.locator('[data-verb-id^="code.search.open/"]');
      await expect(actions).toHaveText(data.results.map((result) => `open ${result.symbol.name} — ${result.filePath}:${result.symbol.location.line}`));
      await expect(finding.locator(".sentence")).toContainText("limited to indexed code");

      await finding.locator('[data-verb-id="flow.scope/open"]').click();
      const scope = page.locator('aside.scope[aria-label="scope — something the computer worked out"]');
      await scope.locator('[data-verb-id="finding.derivation"]').click();
      await expect(scope.locator(".method")).toContainText("kept its returned order");
      await expect(scope.locator(".derivation li")).toHaveText(`indexed symbol matches returned — ${data.results.length} (code.search)`);
      await page.screenshot({ path: test.info().outputPath("real-indexed-symbol-how.png") });
      await scope.locator('[data-verb-id="scope.close"]').click();

      await actions.nth(selectedIndex).focus();
      await page.keyboard.press("Enter");
      const editor = page.locator('section.room[data-room-active="true"][aria-label="editor room"]');
      await expect(editor).toBeVisible();
      await expect(editor.getByRole("region", { name: "the file", exact: true }).locator(".path")).toHaveText(selected.filePath);
      // Compare source lines, excluding the renderer's separate number gutter.
      await expect(editor.locator(".code-block code .src")).toHaveText(readFileSync(join(projectPath, selected.filePath), "utf8").split("\n"));
      await page.screenshot({ path: test.info().outputPath("real-indexed-symbol-editor.png") });
    } finally {
      try {
        if (projectId !== undefined) {
          const deleted = await page.request.delete(`/api/projects/${projectId}`, { headers });
          expect(deleted.status()).toBe(200);
        }
      } finally {
        removeOwnedTemporaryDirectory(projectPath);
      }
    }
  });
});
