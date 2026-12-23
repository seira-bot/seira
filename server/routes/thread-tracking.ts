import { z } from "zod";
import type { RequestAuth } from "../request-auth.ts";
import { renameTracked, setTracked, trackableThread, type TrackingStore } from "../thread-tracking.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface ThreadTrackingDeps {
  store: TrackingStore;
  /** Why this caller may not change the conversation; the check that its other write routes use. */
  cloudThreadRefusal(auth: RequestAuth, threadId: string): string | null;
  groupThreadIsWorking(groupId: string, threadId: string): boolean;
  /** The language that a line in this conversation is written in. */
  language(threadId: string): string | undefined;
}

const TITLE_CHARS = 80;
const renameBody = z.object({ title: z.string().transform((title) => title.replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").trim()).pipe(z.string().min(1).max(TITLE_CHARS)) }).strict();

/** POST /api/threads/:id/track, …/untrack and …/rename {title}: Track this, Don't track, and a new title for tracked work.
 * Each change writes one system line in the thread. The answer says what the thread is now, and whether it changed. */
export function createThreadTrackingRoutes({ store, cloudThreadRefusal, groupThreadIsWorking, language }: ThreadTrackingDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const m = /^\/api\/threads\/([\w-]+)\/(track|untrack|rename)$/.exec(path);
    if (!m || method !== "POST") return PASS;
    const threadId = m[1]!, action = m[2]!;
    // Before the thread is looked up, which can change while the body arrives.
    const body = renameBody.safeParse(action === "rename" ? await readBody(req) : null);
    const thread = trackableThread(store, threadId);
    if (!thread) return json(res, 404, { error: "no such conversation" });
    const notYours = cloudThreadRefusal(auth, threadId);
    if (notYours) return json(res, 403, { error: notYours });
    let changed: boolean;
    if (action === "rename") {
      if (!body.success) return json(res, 400, { error: `title is required and has at most ${TITLE_CHARS} characters` });
      if (thread.task.tracked !== true) return json(res, 409, { error: "this conversation is not tracked" });
      if (thread.kind === "room" && body.data.title !== thread.task.title && groupThreadIsWorking(thread.room.id, threadId)) {
        return json(res, 409, { error: "this task is running — stop it first" });
      }
      changed = renameTracked(store, thread, body.data.title, language(threadId));
    } else changed = setTracked(store, thread, action === "track", language(threadId));
    return json(res, 200, { threadId, tracked: thread.task.tracked === true, title: thread.task.title, changed });
  };
}
