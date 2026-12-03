// @vitest-environment node
import { expect, test, vi } from "vitest";

import { registerAllRoutes } from "../../server/routes/registry.ts";
import { CHATS_BATCH_MAX_ROWS } from "../../shared/constants.ts";
import { chatsStates, ensureChats, feedChanges, resetSwitchFeed } from "../../src/cockpit/rooms/switch-feed.ts";
import { projectChatsFor, resetChats } from "../../src/state/chats.ts";
import { startHttpTestServer } from "../helpers/http-server.ts";
import { createTestUser } from "../helpers/multi-user.ts";

test("the real switch feed loads 12 projects in four HTTP reads including deferral and an oversized conversation list", async () => {
  const srv = await startHttpTestServer({
    prefix: "switch-batch-wire-",
    register: (router, _db, adb) => registerAllRoutes(router, adb),
  });
  const requests: URL[] = [];
  srv.server.on("request", (req) => {
    if (req.method === "GET" && req.url) requests.push(new URL(req.url, srv.baseUrl));
  });
  resetSwitchFeed();
  resetChats();
  try {
    const { cookie, userId } = createTestUser(srv.db, "switch-batch-wire");
    const ids: string[] = [];
    const expected = new Map<string, readonly string[]>();
    srv.db.withTransaction(() => {
      // The first project fits. The second crosses the row cap. The remaining
      // small and empty groups require another request after its last page.
      for (const [index, count] of [1, CHATS_BATCH_MAX_ROWS + 2, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0].entries()) {
        const project = srv.db.createProject({ name: `project-${index}`, path: `/batch-wire/${index}` }, userId);
        ids.push(project.id);
        for (let i = 0; i < count; i++) {
          srv.db.createChat({ project_id: project.id, title: `conversation-${i}` }, userId);
        }
        expected.set(project.id, srv.db.listChats(project.id, userId).map(row => row.id));
      }
    });

    // Supply the browser's same-origin URL resolution and session cookie in
    // Node. Every response comes from the actual router and SQLite database.
    const httpFetch = globalThis.fetch;
    vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input, srv.baseUrl);
      const headers = new Headers(init?.headers);
      headers.set("cookie", cookie);
      return httpFetch(url, { ...init, headers });
    });
    let unsubscribe: () => void = () => {};
    try {
      await new Promise<void>((resolve) => {
        unsubscribe = feedChanges.listen(() => {
          if (ids.every(id => ["loaded", "failed"].includes(chatsStates.get(id) ?? ""))) resolve();
        });
        ensureChats(ids);
      });
    } finally {
      unsubscribe();
    }
    for (const id of ids) {
      expect(chatsStates.get(id)).toBe("loaded");
      expect(projectChatsFor(id).map(chat => chat.id)).toEqual(expected.get(id));
    }

    const reads = requests.map(url => ({
      path: url.pathname,
      ids: url.searchParams.get("projectIds")?.split(","),
      cursor: url.searchParams.has("cursor"),
    }));
    const path = "/api/b/chats.byProjects";
    expect(reads).toEqual([
      { path, ids, cursor: false },
      { path, ids: ids.slice(1), cursor: false },
      { path, ids: [ids[1]], cursor: true },
      { path, ids: ids.slice(2), cursor: false },
    ]);
  } finally {
    vi.unstubAllGlobals();
    resetSwitchFeed();
    resetChats();
    await srv.stop();
  }
});
