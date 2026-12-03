// The internal call behind the person_rhythm tool. Runs inside index.ts's /api/internal/ block after the capability
// bearer is checked. It only reads, and only for the owner's own conversations.
import type { ServerResponse } from "node:http";

import type { json as sendJson } from "../harness/http.ts";
import { PASS } from "./table.ts";

export const RHYTHM_GUEST = "The owner's rhythm is theirs alone, and this conversation was started by someone else.";
export const RHYTHM_NONE = "This place keeps no rhythm.";

export interface RhythmToolDeps {
  /** The answer in words, or null where nothing is recorded. */
  text(): string | null;
  guestDriven(threadId: string): boolean;
}

export function createRhythmInternalRoutes(deps: RhythmToolDeps | undefined) {
  return async (ctx: { method: string; path: string; res: ServerResponse; json: typeof sendJson; threadId: string }): Promise<typeof PASS | void> => {
    if (!deps || ctx.method !== "GET" || ctx.path !== "/api/internal/rhythm") return PASS;
    if (deps.guestDriven(ctx.threadId)) return void ctx.json(ctx.res, 403, { error: RHYTHM_GUEST });
    const text = deps.text();
    return void (text === null ? ctx.json(ctx.res, 404, { error: RHYTHM_NONE }) : ctx.json(ctx.res, 200, { text }));
  };
}
