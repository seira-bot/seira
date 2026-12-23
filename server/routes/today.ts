import { routineVisible, startRunVisible, type VisibleSet } from "../bot-visibility.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { NeedsYouItem } from "../../shared/today.ts";
import { ANSWERED_ASKS_DEFAULT, ANSWERED_ASKS_MAX } from "../../shared/today.ts";
import { answeredAsks } from "../answered-asks.ts";
import { countsAsNeed } from "../../shared/today.ts";
import type { BoardCard } from "../../shared/board.ts";
import { needsYouNow, todayReport, type InboxWaits, type TodaySources, type TodayViewer } from "../today.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface TodayRouteDeps {
  sources: () => TodaySources;
  visibleFor: (auth: RequestAuth) => VisibleSet;
  /** A Team Cloud: whether an ask in this conversation is this session's person's. */
  asks?: (auth: RequestAuth, botId: string | undefined, threadId: string) => boolean;
  /** A Team Cloud: the teammate tags and passed messages waiting for this session's person, after everything else. */
  messages?: (auth: RequestAuth) => NeedsYouItem[];
  /** The open asks and decisions in this session's Inbox; undefined for someone without one. */
  inbox?: (auth: RequestAuth) => InboxWaits | undefined;
  /** The conversations and todos that wait on this session's person on their Board. */
  waitingCards?: (auth: RequestAuth) => readonly BoardCard[];
  now?: () => number;
}

function viewerOf(deps: TodayRouteDeps, auth: RequestAuth): TodayViewer {
  const visible = deps.visibleFor(auth);
  const { asks, waitingCards } = deps;
  const inbox = deps.inbox?.(auth);
  return {
    admin: auth.scopes.includes("admin"),
    thread: (threadId) => visible.thread(threadId),
    routine: (routine) => routineVisible(routine, visible),
    run: (run) => startRunVisible(run, visible),
    ...(asks ? { asks: (botId: string | undefined, threadId: string) => asks(auth, botId, threadId) } : {}),
    ...(inbox ? { inbox } : {}),
    ...(waitingCards ? { waitingCards: () => waitingCards(auth) } : {}),
  };
}

/** The one list of what needs this session's person now. The Inbox, the Board and a place's dot in the rail all count it. */
export const needsYouFor = (deps: TodayRouteDeps, auth: RequestAuth): NeedsYouItem[] =>
  [...needsYouNow(deps.sources(), viewerOf(deps, auth), deps.now?.() ?? Date.now()), ...(deps.messages?.(auth) ?? [])];

export const needsYouCount = (deps: TodayRouteDeps, auth: RequestAuth): number => needsYouFor(deps, auth).filter(countsAsNeed).length;

/** GET /api/today?since=<epoch ms>: `since` is the viewer's local midnight, or the start of a longer window.
 * GET /api/needs-you: only what needs this person now.
 * GET /api/needs-you/answered?limit=<1 to 50>: the questions and approvals already answered, newest first, 20 unless
 * told otherwise. A question comes with its answer, an approval with its verdict and never with the tool's input. */
export function createTodayRoutes(deps: TodayRouteDeps): RouteHandler {
  const viewerFor = (auth: RequestAuth): TodayViewer => viewerOf(deps, auth);
  return async ({ res, path, method, url, auth, json }) => {
    if (path === "/api/needs-you") {
      if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      return json(res, 200, { items: needsYouFor(deps, auth) });
    }
    if (path === "/api/needs-you/answered") {
      if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      const limit = Number(url.searchParams.get("limit") ?? ANSWERED_ASKS_DEFAULT);
      if (!Number.isInteger(limit) || limit < 1) return json(res, 400, { error: "limit must be a whole number from 1" });
      return json(res, 200, { items: answeredAsks(deps.sources(), viewerFor(auth), Math.min(limit, ANSWERED_ASKS_MAX), deps.now?.() ?? Date.now()) });
    }
    if (path !== "/api/today") return PASS;
    if (method !== "GET") return json(res, 405, { error: "method not allowed" });
    const since = Number(url.searchParams.get("since") ?? Number.NaN);
    if (!Number.isFinite(since)) return json(res, 400, { error: "since must be a time in milliseconds" });
    const report = todayReport(deps.sources(), viewerFor(auth), since, deps.now?.() ?? Date.now());
    return json(res, 200, { ...report, needsYou: [...report.needsYou, ...(deps.messages?.(auth) ?? [])] });
  };
}
