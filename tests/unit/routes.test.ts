// @vitest-environment node
import { DatabaseSync } from "node:sqlite";
import { describe, test, expect, beforeAll, afterAll } from "vitest";

import { registerAllRoutes } from "../../server/routes/registry.ts";
import type { ChatSummaryView } from "../../server/routes/views.ts";
import type { BlockResponse } from "../../shared/block-contract.ts";
import { TRACE_ID_HEADER } from "../../shared/constants.ts";
import type { ProjectChatsBatch } from "../../shared/wire-types.ts";
import { createTestUser, type TestUser } from "../helpers/multi-user.ts";
import { startHttpTestServer, type HttpTestServer } from "../helpers/http-server.ts";
import { makeJsonRequest } from "../helpers/json-request.ts";

/**
 * Integration test: real HTTP server backed by a fresh file-based
 * SQLite DB. Exercises the full request → route → DB → response cycle
 * for every chat/auto-checks endpoint.
 */

let srv: HttpTestServer;
let tester: TestUser;
let req: ReturnType<typeof makeJsonRequest>;

beforeAll(async () => {
  srv = await startHttpTestServer({
    prefix: "ch-web-routes-",
    register: (router, _db, adb) => registerAllRoutes(router, adb),
  });
  // v12: multi-user — register a user + create an auth session so the routes'
  // requireUserContext gate resolves a caller. The auth cookie is sent with
  // every request below.
  tester = createTestUser(srv.db, "routes-tester");
  req = makeJsonRequest(() => srv.baseUrl, () => tester.cookie);
});

afterAll(async () => {
  if (srv) await srv.stop();
});

describe("routes: projects + chats + auto-checks", () => {
  test("POST /api/projects creates a project (201)", async () => {
    const r = await req("/api/projects", { method: "POST", body: { name: "alpha", path: "/a" } });
    expect(r.status).toBe(201);
    expect((r.body as { id: string }).id).toMatch(/-/);
    expect((r.body as { name: string }).name).toBe("alpha");
    expect((r.body as { updatedAt: string }).updatedAt).toBeDefined();
  });

  test("the same folder cannot be registered twice, even by its owner", async () => {
    // The ownership gate answers by the row registered at the location, so a
    // second row at one folder made the first read as somebody else's.
    const r = await req("/api/projects", { method: "POST", body: { name: "alpha-again", path: "/a" } });
    expect(r.status, JSON.stringify(r.body)).toBe(409);
    expect((r.body as { error: string }).error).toBe("project_path_taken");
  });

  test("GET /api/projects returns the list", async () => {
    const r = await req("/api/projects");
    expect(r.status).toBe(200);
    expect(Array.isArray(r.body)).toBe(true);
    expect((r.body as unknown[]).length).toBeGreaterThanOrEqual(1);
  });

  test("GET /api/projects serves the list in REAL-ACTIVITY order (the river's display order)", async () => {
    // The switch-river CLS finding, pinned at the route: the wire order IS
    // the order the river displays — an old-created project whose
    // conversation just moved leads the list, with `updatedAt` carrying the
    // activity instant. The db-client arm pins the measure's SQL; this arm
    // pins that the route + view forward it.
    const older = await req("/api/projects", {
      method: "POST",
      body: { name: "cls-older", path: "/cls/older" },
    });
    await new Promise((res) => setTimeout(res, 3));
    const newer = await req("/api/projects", {
      method: "POST",
      body: { name: "cls-newer", path: "/cls/newer" },
    });
    const olderId = (older.body as { id: string }).id;
    const newerId = (newer.body as { id: string }).id;
    // Real work in the OLDER project: its conversation becomes the newest
    // activity anywhere.
    const chat = await req(`/api/projects/${olderId}/chats`, {
      method: "POST",
      body: { title: "recent work" },
    });
    const chatId = (chat.body as { id: string }).id;
    await req(`/api/chats/${chatId}/messages`, {
      method: "POST",
      body: { role: "user", content: "hello" },
    });

    const list = await req("/api/projects");
    expect(list.status).toBe(200);
    const rows = (list.body as ReadonlyArray<{ id: string; updatedAt: string }>)
      .filter((p) => p.id === olderId || p.id === newerId);
    expect(rows.map((p) => p.id)).toEqual([olderId, newerId]);
    expect(rows[0]!.updatedAt > rows[1]!.updatedAt).toBe(true);
  });

  test("GET /api/projects/:id returns 404 for unknown id", async () => {
    const r = await req("/api/projects/nope");
    expect(r.status).toBe(404);
    expect((r.body as { error: string }).error).toBe("not_found");
  });

  test("DELETE /api/projects/:id removes the project and cascades", async () => {
    // Create a project with a chat + message to verify cascade.
    const p = await req("/api/projects", { method: "POST", body: { name: "del", path: "/del" } });
    const pid = (p.body as { id: string }).id;
    const c = await req(`/api/projects/${pid}/chats`, { method: "POST", body: { title: "del-chat" } });
    expect(c.status).toBe(201);
    const cid = (c.body as { id: string }).id;
    await req(`/api/chats/${cid}/messages`, { method: "POST", body: { role: "user", content: "x" } });

    // Delete the project
    const del = await req(`/api/projects/${pid}`, { method: "DELETE" });
    expect(del.status).toBe(200);
    expect((del.body as { deleted: boolean; id: string }).deleted).toBe(true);

    // Project is gone
    const after = await req(`/api/projects/${pid}`);
    expect(after.status).toBe(404);

    // Chat is gone (cascade)
    const chatAfter = await req(`/api/chats/${cid}/messages`);
    expect(chatAfter.status).toBe(404);

    // Deleting again → 404
    const again = await req(`/api/projects/${pid}`, { method: "DELETE" });
    expect(again.status).toBe(404);
  });

  test("project → many chats: nested + flat + query forms", async () => {
    // Create a project
    const p = await req("/api/projects", { method: "POST", body: { name: "p1", path: "/p1" } });
    const pid = (p.body as { id: string }).id;

    // Nested form: POST /api/projects/:id/chats
    const c1 = await req(`/api/projects/${pid}/chats`, { method: "POST", body: { title: "c1" } });
    expect(c1.status).toBe(201);
    expect((c1.body as { title: string }).title).toBe("c1");

    // Flat form: POST /api/chats with projectId in body
    const c2 = await req("/api/chats", { method: "POST", body: { projectId: pid, title: "c2" } });
    expect(c2.status).toBe(201);
    expect((c2.body as { projectId: string }).projectId).toBe(pid);

    // Nested form: GET /api/projects/:id/chats
    const nestedList = await req(`/api/projects/${pid}/chats`);
    expect(nestedList.status).toBe(200);
    expect((nestedList.body as unknown[]).length).toBe(2);

    // Flat form: GET /api/chats?projectId=X
    const flatList = await req(`/api/chats?projectId=${pid}`);
    expect(flatList.status).toBe(200);
    expect((flatList.body as unknown[]).length).toBe(2);

    // GET /api/chats without projectId → 400
    const badList = await req("/api/chats");
    expect(badList.status).toBe(400);
  });

  test("POST /api/projects/:id/chats returns 404 for unknown project", async () => {
    const r = await req("/api/projects/nope/chats", { method: "POST", body: { title: "x" } });
    expect(r.status).toBe(404);
  });

  test("messages: append + list + history round-trip", async () => {
    const p = await req("/api/projects", { method: "POST", body: { name: "msgs", path: "/m" } });
    const pid = (p.body as { id: string }).id;
    const c = await req(`/api/projects/${pid}/chats`, { method: "POST", body: { title: "msgs-chat" } });
    const cid = (c.body as { id: string }).id;

    // Append a user message
    const m1 = await req(`/api/chats/${cid}/messages`, {
      method: "POST",
      body: { role: "user", content: "hello" },
    });
    expect(m1.status).toBe(201);
    expect((m1.body as { role: string }).role).toBe("user");

    // Append an assistant message
    await req(`/api/chats/${cid}/messages`, {
      method: "POST",
      body: { role: "assistant", content: "hi back" },
    });

    // List messages
    const list = await req(`/api/chats/${cid}/messages`);
    expect(list.status).toBe(200);
    expect((list.body as unknown[]).length).toBe(2);

    // History (composite)
    const history = await req(`/api/chats/${cid}/history`);
    expect(history.status).toBe(200);
    const hist = history.body as { chat: { id: string }; messages: unknown[]; toolCalls: unknown[] };
    expect(hist.chat.id).toBe(cid);
    expect(hist.messages.length).toBe(2);
    expect(hist.toolCalls.length).toBe(0);
  });

  test("timeline refs: append + list", async () => {
    const p = await req("/api/projects", { method: "POST", body: { name: "tl", path: "/tl" } });
    const pid = (p.body as { id: string }).id;
    const c = await req(`/api/projects/${pid}/chats`, { method: "POST", body: { title: "tl-chat" } });
    const cid = (c.body as { id: string }).id;

    const ref = await req(`/api/chats/${cid}/timeline`, {
      method: "POST",
      body: { eventId: "evt-1", eventType: "tool", timestamp: new Date().toISOString(), metadata: { runId: "r1" } },
    });
    expect(ref.status).toBe(201);
    expect((ref.body as { eventId: string }).eventId).toBe("evt-1");

    const list = await req(`/api/chats/${cid}/timeline`);
    expect(list.status).toBe(200);
    expect((list.body as unknown[]).length).toBe(1);
  });

  test("metrics snapshots: append + list", async () => {
    const p = await req("/api/projects", { method: "POST", body: { name: "m", path: "/m-metrics" } });
    const pid = (p.body as { id: string }).id;
    const c = await req(`/api/projects/${pid}/chats`, { method: "POST", body: { title: "m-chat" } });
    const cid = (c.body as { id: string }).id;

    const snap = await req(`/api/chats/${cid}/metrics`, {
      method: "POST",
      body: { snapshot: { totalCalls: 42 } },
    });
    expect(snap.status).toBe(201);
    expect((snap.body as { snapshot: { totalCalls: number } }).snapshot.totalCalls).toBe(42);

    const list = await req(`/api/chats/${cid}/metrics`);
    expect(list.status).toBe(200);
    expect((list.body as unknown[]).length).toBe(1);
  });

  /**
   * The trimming route is gone. It used to DELETE the messages after the
   * anchor, which made the deletion the only thing that could be undone — the
   * content was already unrecoverable. Withdrawal replaced it: the rows stay
   * and the fold at read time decides what the model receives.
   *
   * Asserting the 404 alone would pass just as well if the route had been
   * renamed to something that still deletes, so the second half is the one
   * that matters: the messages must still be there afterwards.
   */
  test("the trimming rollback route is gone, and nothing it would have destroyed is", async () => {
    const p = await req("/api/projects", { method: "POST", body: { name: "rb", path: "/rb" } });
    const pid = (p.body as { id: string }).id;
    const c = await req(`/api/projects/${pid}/chats`, { method: "POST", body: { title: "rb-chat" } });
    const cid = (c.body as { id: string }).id;

    const m1 = await req(`/api/chats/${cid}/messages`, { method: "POST", body: { role: "user", content: "first" } });
    await req(`/api/chats/${cid}/messages`, { method: "POST", body: { role: "assistant", content: "second" } });
    await req(`/api/chats/${cid}/messages`, { method: "POST", body: { role: "user", content: "third" } });

    const anchorId = (m1.body as { id: string }).id;
    const rb = await req(`/api/chats/${cid}/rollback`, { method: "POST", body: { toMessageId: anchorId } });
    expect(rb.status).toBe(404);

    const list = await req(`/api/chats/${cid}/messages`);
    expect((list.body as unknown[]).length).toBe(3);
  });

  test("auto-checks: project + chat scoped", async () => {
    const p = await req("/api/projects", { method: "POST", body: { name: "ac", path: "/ac" } });
    const pid = (p.body as { id: string }).id;
    const c = await req(`/api/projects/${pid}/chats`, { method: "POST", body: { title: "ac-chat" } });
    const cid = (c.body as { id: string }).id;

    // Project-scoped check
    const pc = await req(`/api/projects/${pid}/auto-checks`, {
      method: "POST",
      body: { checkName: "lint", status: "passed", output: { errors: 0 } },
    });
    expect(pc.status).toBe(201);
    expect((pc.body as { projectId: string }).projectId).toBe(pid);
    expect((pc.body as { chatId: string | null }).chatId).toBeNull();

    // Chat-scoped check
    const cc = await req(`/api/projects/${pid}/auto-checks`, {
      method: "POST",
      body: { checkName: "typecheck", status: "running", output: {}, chatId: cid },
    });
    expect(cc.status).toBe(201);
    expect((cc.body as { chatId: string | null }).chatId).toBe(cid);

    // List project checks (project-level ONLY — chat_id IS NULL). The
    // chat-scoped "typecheck" does NOT leak into the project list.
    const plist = await req(`/api/projects/${pid}/auto-checks`);
    expect(plist.status).toBe(200);
    expect((plist.body as unknown[]).length).toBe(1);
    expect(((plist.body as Array<{ checkName: string }>)[0]!).checkName).toBe("lint");

    // List chat checks (chat-level ONLY — the chat-scoped one).
    const clist = await req(`/api/chats/${cid}/auto-checks`);
    expect(clist.status).toBe(200);
    expect((clist.body as unknown[]).length).toBe(1);
    expect(((clist.body as Array<{ checkName: string }>)[0]!).checkName).toBe("typecheck");

    // Dedup: re-running the same project-level check replaces, not
    // duplicates. Use a NON-runnable check name ("build") so the caller-
    // supplied status is honored (runnable checks like lint re-run the real
    // check and return its outcome, not the request status).
    const pc2 = await req(`/api/projects/${pid}/auto-checks`, {
      method: "POST",
      body: { checkName: "build", status: "failed", output: { errors: 2 } },
    });
    expect(pc2.status).toBe(201);
    const plist2 = await req(`/api/projects/${pid}/auto-checks`);
    expect((plist2.body as unknown[]).length).toBe(2); // lint + build (not 3)
    const build = (plist2.body as Array<{ checkName: string; status: string }>).find((c) => c.checkName === "build");
    expect(build?.status).toBe("failed"); // caller status honored (non-runnable)
    // Re-running "build" again replaces, not duplicates.
    await req(`/api/projects/${pid}/auto-checks`, {
      method: "POST",
      body: { checkName: "build", status: "passed", output: {} },
    });
    const plist3 = await req(`/api/projects/${pid}/auto-checks`);
    expect((plist3.body as unknown[]).length).toBe(2); // still 2, not 3
  });

  test("auto-checks default status is 'running' when omitted", async () => {
    const p = await req("/api/projects", { method: "POST", body: { name: "ac2", path: "/ac2" } });
    const pid = (p.body as { id: string }).id;
    const r = await req(`/api/projects/${pid}/auto-checks`, {
      method: "POST",
      body: { checkName: "build" },
    });
    expect(r.status).toBe(201);
    expect((r.body as { status: string }).status).toBe("running");
  });

  test("invalid input returns 400 (Zod parse throws with invalid_ code)", async () => {
    // Empty name should fail Zod validation → 400 from the router's
    // statusForError mapping for `invalid_*` codes.
    const r = await req("/api/projects", { method: "POST", body: { name: "", path: "/x" } });
    expect(r.status).toBe(400);
    expect((r.body as { error: string }).error).toBe("invalid_project_input");
  });
});

describe("chats.byProjects over HTTP", () => {
  function seedProject(name: string, chatCount = 0, userId = tester.userId): string {
    const project = srv.db.createProject({ name, path: `/${name}` }, userId);
    for (let i = 0; i < chatCount; i++) {
      srv.db.createChat({ project_id: project.id, title: `chat ${String(i)}` }, userId);
    }
    return project.id;
  }

  function batchPath(ids: readonly string[], options: Record<string, string> = {}): string {
    const query = new URLSearchParams({ projectIds: ids.join(","), rowLimit: "3", ...options });
    return `/api/b/chats.byProjects?${query.toString()}`;
  }

  async function readBatch(
    ids: readonly string[],
    options?: Record<string, string>,
    user = tester,
  ): Promise<ProjectChatsBatch<ChatSummaryView>> {
    const response = await req(batchPath(ids, options), { cookie: user.cookie });
    expect(response.status).toBe(200);
    const { data, meta } = response.body as BlockResponse<ProjectChatsBatch<ChatSummaryView>>;
    expect(meta.actor).toBe(`user:${user.userId}`);
    expect(meta.traceId).toBeTruthy();
    expect(meta.traceId).toBe(response.headers.get(TRACE_ID_HEADER));
    expect(meta).not.toHaveProperty("eventId");
    return data;
  }

  async function singleProject(projectId: string): Promise<readonly ChatSummaryView[]> {
    const response = await req(`/api/projects/${projectId}/chats`);
    expect(response.status).toBe(200);
    return response.body as readonly ChatSummaryView[];
  }

  test("only owned live projects appear, including empty ones, with the same chats as their own GET", async () => {
    const full = seedProject("batch-full", 2);
    const second = seedProject("batch-second", 1);
    const empty = seedProject("batch-empty");
    const trashed = seedProject("batch-trashed", 1);
    const foreign = seedProject("batch-foreign", 1, createTestUser(srv.db, "batch-other").userId);
    const removed = srv.db.createChat({ project_id: full, title: "removed" }, tester.userId);
    expect(srv.db.deleteChat(removed.id, tester.userId)).toBe(true);
    expect(srv.db.deleteProject(trashed, tester.userId)).toBe(true);

    const ids = [full, empty, foreign, trashed, "no-such-project", second, full];
    expect((await req(batchPath(ids), { cookie: null })).status).toBe(401);
    expect(await readBatch(ids, { rowLimit: "4" })).toEqual({
      byProject: { [full]: await singleProject(full), [second]: await singleProject(second), [empty]: [] },
      deferredProjectIds: [],
      partial: null,
    });
  });

  test("a full page defers only the other owned groups and every deferred group can finish", async () => {
    const projects = ["first", "second", "third"].map((name) => seedProject(`batch-defer-${name}`, 3));
    const foreign = seedProject("batch-defer-foreign", 1, createTestUser(srv.db, "batch-defer-other").userId);
    const trashed = seedProject("batch-defer-trashed", 1);
    expect(srv.db.deleteProject(trashed, tester.userId)).toBe(true);

    let pending = [...projects];
    let request = [...pending, foreign, trashed, "absent-id", projects[0]!];
    for (let i = 0; i < projects.length; i++) {
      const page = await readBatch(request, { rowLimit: i === 0 ? "4" : "3" });
      expect(page.partial).toBeNull();
      const id = pending[0]!;
      expect(Object.keys(page.byProject)).toEqual([id]);
      expect(page.byProject[id]).toEqual(await singleProject(id));
      expect(page.byProject[id]).toHaveLength(3);
      pending = pending.slice(1);
      expect(page.deferredProjectIds).toEqual(pending);
      request = [...page.deferredProjectIds];
    }
    expect(pending).toEqual([]);
  });

  test("a single oversized group finishes in bounded pages in the per-project order", async () => {
    // One timestamp across page boundaries forces the stable chat tiebreaker.
    const projectId = seedProject("batch-oversized", 7);
    // Older chat timestamps are valid ordering keys even when stored without fractional seconds.
    const raw = new DatabaseSync(srv.db.path);
    try {
      raw.prepare("UPDATE chats SET updated_at = ? WHERE project_id = ?").run("2026-09-28T00:00:00Z", projectId);
    } finally {
      raw.close();
    }
    const oldest = (await singleProject(projectId)).at(-1)!;
    expect(srv.db.setChatPinned(oldest.id, true, tester.userId)).not.toBeNull();
    const expected = await singleProject(projectId);
    expect(expected.map((chat) => chat.title)).toEqual(["chat 0", "chat 6", "chat 5", "chat 4", "chat 3", "chat 2", "chat 1"]);

    let cursor: string | null = null;
    const cursors = new Set<string>();
    for (let offset = 0; offset < expected.length; offset += 3) {
      const page = await readBatch([projectId], cursor === null ? {} : { cursor });
      expect(page.byProject).toEqual({});
      expect(page.deferredProjectIds).toEqual([]);
      expect(page.partial?.projectId).toBe(projectId);
      expect(page.partial!.rows).toEqual(expected.slice(offset, offset + 3));
      cursor = page.partial!.nextCursor;
      if (offset + 3 < expected.length) {
        expect(cursor).toEqual(expect.any(String));
        expect(cursor).not.toBe("");
        expect(cursors.has(cursor!)).toBe(false);
        cursors.add(cursor!);
      } else {
        expect(cursor).toBeNull();
      }
    }

    const otherProject = seedProject("batch-cursor-other");
    const firstCursor = [...cursors][0]!;
    for (const ids of [[otherProject], [projectId, otherProject]]) {
      expect((await req(batchPath(ids, { cursor: firstCursor }))).status).toBe(400);
    }
    expect((await req(batchPath([projectId], { cursor: "malformed" }))).status).toBe(400);

    const absent = { byProject: {}, deferredProjectIds: [], partial: null };
    const continuation = { cursor: firstCursor };
    const otherUser = createTestUser(srv.db, "batch-cursor-reader");
    expect(await readBatch([projectId], continuation, otherUser)).toEqual(absent);
    expect(await readBatch(["absent-project"], continuation)).toEqual(absent);
    expect(srv.db.deleteProject(projectId, tester.userId)).toBe(true);
    expect(await readBatch([projectId], continuation)).toEqual(absent);
  });

  test("the project limit counts distinct ids, and missing ids and invalid row limits are refused", async () => {
    const { CHATS_BATCH_MAX_PROJECTS, CHATS_BATCH_MAX_ROWS } = await import("../../shared/constants.ts");
    const ids = Array.from({ length: CHATS_BATCH_MAX_PROJECTS }, (_, i) => `unowned-${String(i)}`);
    expect((await req(batchPath(ids))).status).toBe(200);
    expect((await req(batchPath([...ids, ids[0]!]))).status).toBe(200);
    const over = await req(batchPath([...ids, "one-more"]));
    expect(over.status).toBe(400);
    expect(over.body).toMatchObject({ error: "invalid_query" });
    expect((await req("/api/b/chats.byProjects")).status).toBe(400);
    expect((await req(batchPath(["", ""]))).status).toBe(400);
    expect((await req(batchPath(ids, { rowLimit: String(CHATS_BATCH_MAX_ROWS) }))).status).toBe(200);
    for (const rowLimit of ["0", "-1", "1.5", "invalid", String(CHATS_BATCH_MAX_ROWS + 1)]) {
      expect((await req(batchPath([ids[0]!], { rowLimit }))).status).toBe(400);
    }
  });
});
