// The person's side of sharing a document or a sheet as a read-only page: GET says where its copy is and who can open it,
// POST publishes it as it is now. Unpublish is the page's own (published-pages.ts). Admin scope, like every publish.
import { z } from "zod";

import { atLeast } from "../../shared/bot-access.ts";
import { PAGE_ID } from "../../shared/published-page.ts";
import type { ShareState } from "../../shared/shared-copy.ts";
import { copyOrigin, type ChatCopies } from "../pages/chat-copies.ts";
import { PASS, type RouteHandler } from "./table.ts";

const ROUTE = /^\/api\/(document|sheet)s\/([a-z]{3}_[0-9a-z]{16})\/share$/;
const shareBody = z.object({ seq: z.number().int().min(0), pageId: z.string().regex(PAGE_ID).optional(), access: z.enum(["link", "invited"]).optional() }).strict();

export function createSharedCopyRoutes(copies: ChatCopies): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const match = ROUTE.exec(path);
    if (!match) return PASS;
    const kind = match[1]!, origin = copyOrigin(match[2]!);
    const threadId = origin?.kind === kind ? copies.summary(origin)?.threadId : undefined, visible = copies.visible(auth);
    const levels = threadId && visible.thread(threadId) ? copies.threadBots(threadId).map((botId) => visible.level(botId)) : [];
    if (!origin || !threadId || !levels.length || levels.includes("none")) return json(res, 404, { error: `This ${kind} does not exist.`, code: `${kind}_not_found` });
    if (!levels.every((level) => atLeast(level, "chat"))) return json(res, 403, { error: `You can read this ${kind}, but you cannot share it.`, code: `${kind}_read_only` });
    if (method === "GET") return json(res, 200, await copies.state(origin));
    if (method !== "POST") return json(res, 405, { error: "method not allowed" });
    const body = shareBody.safeParse(await readBody(req, 4_096));
    if (!body.success) return json(res, 400, { error: "Share takes seq, the change you saw, and optionally pageId and access." });
    const outcome = await copies.publish(origin, { threadId, seen: body.data, post: () => null });
    if (outcome.status !== 200) {
      const { status, text, card, reason, code } = outcome;
      return json(res, status, { error: text, ...(card ? { card } : {}), ...(reason ? { reason } : {}), ...(code ? { code } : {}) });
    }
    const { masked, cut, check } = outcome;
    const state: ShareState = { ...await copies.state(origin), ...(masked ? { masked } : {}), ...(cut ? { cut } : {}), ...(check ? { check } : {}) };
    json(res, 200, state);
  };
}
