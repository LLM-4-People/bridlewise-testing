/** Read the switch room's project conversations in bounded batches. */
import { z } from "zod";
import { CHATS_BATCH_MAX_PROJECTS, CHATS_BATCH_MAX_ROWS } from "../../shared/constants.ts";
import type { ProjectChatsBatch } from "../../shared/wire-types.ts";
import { requireUserContext } from "../auth/user-context.ts";
import type { AsyncDbClient } from "../db/async-client.ts";
import { BadRequestError } from "../kernel/errors.ts";
import { chatToView, type ChatSummaryView } from "../routes/views.ts";
import { defineBlock, type BlockHandlerContext } from "./define.ts";

const ByProjectsInput = z.strictObject({
  projectIds: z.string(),
  rowLimit: z.coerce.number().int().positive().max(CHATS_BATCH_MAX_ROWS).optional(),
  cursor: z.string().min(1).optional(),
});

const rows = z.array(z.unknown());
const ByProjectsOutput = z.strictObject({
  byProject: z.record(z.string(), rows),
  deferredProjectIds: z.array(z.string()),
  partial: z.strictObject({ projectId: z.string(), rows, nextCursor: z.string().nullable() }).nullable(),
});

export function defineChatsBlocks(db: AsyncDbClient): void {
  defineBlock({
    id: "chats.byProjects",
    title: "Conversations of several projects",
    description: "Read complete groups of conversations for your active projects. Retry deferred projects and follow the cursor on an oversized group.",
    read: {
      input: ByProjectsInput,
      output: ByProjectsOutput,
      handler: async (input: z.infer<typeof ByProjectsInput>, { ctx }: BlockHandlerContext): Promise<ProjectChatsBatch<ChatSummaryView>> => {
        const user = await requireUserContext(ctx, db);
        const ids = [...new Set(input.projectIds.split(",").filter(Boolean))];
        if (ids.length === 0 || ids.length > CHATS_BATCH_MAX_PROJECTS) {
          throw new BadRequestError(`Name between 1 and ${CHATS_BATCH_MAX_PROJECTS} distinct projects.`, "invalid_query");
        }
        if (input.cursor !== undefined && ids.length !== 1) {
          throw new BadRequestError("A conversation cursor continues one project.", "invalid_query");
        }
        const batch = await db.listChatsForProjects(ids, user.userId, input.rowLimit ?? CHATS_BATCH_MAX_ROWS, input.cursor);
        return {
          byProject: Object.fromEntries(Object.entries(batch.byProject).map(([id, chats]) => [id, chats.map(chatToView)])),
          deferredProjectIds: batch.deferredProjectIds,
          partial: batch.partial && { ...batch.partial, rows: batch.partial.rows.map(chatToView) },
        };
      },
    },
  });
}
