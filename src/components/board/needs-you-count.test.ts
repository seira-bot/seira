import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import { BOARD_STUCK_MS, type BoardCard, type BoardView } from "../../../shared/board";
import type { InboxView } from "../../../shared/inbox";
import type { NeedsYouItem } from "../../../shared/today";
import type { BoardSources } from "../../../server/board";
import type { BoardClosure } from "../../../server/board-closed";
import { SEES_EVERYTHING, VisibleSet } from "../../../server/bot-visibility";
import { DATA_DIR } from "../../../server/config";
import { createPlaceInbox } from "../../../server/host/place-inbox";
import { closeMessageDb, openCardRows } from "../../../server/message-db";
import type { RequestAuth } from "../../../server/request-auth";
import { createBoardRoutes, waitingCardsFor, type BoardRouteDeps } from "../../../server/routes/board";
import { createInboxRoutes, type InboxRouteDeps } from "../../../server/routes/inbox";
import type { RouteContext, RouteHandler } from "../../../server/routes/table";
import { createTodayRoutes, needsYouCount, type TodayRouteDeps } from "../../../server/routes/today";
import { Store } from "../../../server/store";
import { waitingCount } from "../inbox/inbox-view";
import { cardsIn, needsYouTotal } from "./board-model";

const NOW = Date.now();
const AUTH = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
let dataDir: string;

beforeEach(() => {
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
  dataDir = mkdtempSync(join(tmpdir(), "needs-you-count-"));
});
afterEach(() => { closeMessageDb(); rmSync(dataDir, { recursive: true, force: true }); });

function place() {
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const atlas = store.createBot({ name: "Atlas" });
  const work = store.createTask(atlas.id, "Launch post", false)!;
  const asked = store.appendMessage(atlas.threadId, { role: "bot", kind: "options", at: NOW - 1_000,
    card: { title: "Which list?", subtitle: "", options: ["A", "B"], requestType: "question", requestId: "q1" } });
  const quietSince: Record<string, number> = {};
  const activity: Record<string, string> = { [atlas.threadId]: "waiting-on-you" };
  const handoffs = [
    { id: "h0", rootId: "h0", botId: atlas.id, threadId: atlas.threadId, text: "Launch", createdAt: NOW - 9_000, status: "source", result: "", mode: "work" },
    { id: "h1", rootId: "h0", parentId: "h0", botId: atlas.id, threadId: work.threadId, text: "Draft the post", createdAt: NOW - 9_000, status: "failed", result: "The page did not load", mode: "work" },
  ] as ReturnType<BoardSources["handoffs"]>;
  const runs: Array<Record<string, unknown>> = [{ id: "r1", routineId: "weekly", routineName: "Weekly report", botId: atlas.id, status: "failed", manual: false, scheduledFor: NOW - 8_000, finishedAt: NOW - 7_000, error: "Sheet not found" }];
  const todo = { id: "t1", title: "Plan the offsite", status: "open", start: { kind: "free" }, rank: 1, madeBy: { kind: "person", name: "R" }, attempts: 0, depth: 0, createdAt: NOW, updatedAt: NOW };
  const visible = new VisibleSet(store.bots, store.groups, SEES_EVERYTHING);

  const inbox = createPlaceInbox({
    dataDir, store, openCards: openCardRows, live: () => true, viewer: () => ({ kind: "owner" }), sees: () => true, mayAnswer: () => true,
    guestOf: () => null, guestName: () => undefined, handedBy: () => null, send: () => undefined,
  });
  inbox.message(atlas.id, atlas.threadId, "The report is ready.");
  const closed = new Map<string, BoardClosure>();
  const board: BoardRouteDeps = {
    visibleFor: () => visible, closures: { get: (id: string) => closed.get(id), close: () => undefined } as unknown as BoardRouteDeps["closures"], closerName: () => "R", todoActions: {} as BoardRouteDeps["todoActions"],
    sources: () => ({
      handoffs: () => handoffs, runs: () => runs as unknown as ReturnType<BoardSources["runs"]>, todos: () => ({ todos: [todo as never], picker: null }),
      threads: store.bots.flatMap((bot) => store.tasks(bot.id).map((task) => ({ botId: bot.id, task: { threadId: task.threadId, title: task.title, createdAt: task.createdAt, activity: activity[task.threadId], ...(quietSince[task.threadId] ? { tracked: true as const, updatedAt: quietSince[task.threadId] } : {}), ...(task.routineRunId ? { routineRunId: task.routineRunId } : {}) } }))),
    }),
  };
  const today: TodayRouteDeps = {
    visibleFor: () => visible, inbox: inbox.waiting, waitingCards: (auth) => waitingCardsFor(board, auth),
    sources: () => ({ bots: store.bots, groups: store.groups, engines: [], parked: [], handoffs: () => handoffs, routines: { listRoutines: () => [], listRuns: () => runs as never } }),
  };
  const routes: RouteHandler[] = [createTodayRoutes(today), createBoardRoutes(board),
    createInboxRoutes({ view: inbox.view, count: (auth) => needsYouCount(today, auth) } as InboxRouteDeps)];
  const get = async <T,>(target: string): Promise<T> => {
    const url = new URL(target, "http://127.0.0.1"), path = url.pathname;
    let body: unknown;
    for (const route of routes) {
      await route({ req: {} as IncomingMessage, res: {} as ServerResponse, url, path, method: "GET", auth: AUTH, readBody: async () => ({}),
        json: ((_res: ServerResponse, _status: number, sent: unknown) => { body = sent; }) as RouteContext["json"] });
      if (body !== undefined) return body as T;
    }
    throw new Error(`no route for ${target}`);
  };
  /** One refresh of every reader. */
  const refresh = async () => {
    const [{ items }, view, { count }, { cards }] = await Promise.all([
      get<{ items: NeedsYouItem[] }>("/api/needs-you"), get<InboxView>("/api/inbox"), get<{ count: number }>("/api/inbox/count"), get<BoardView>("/api/board"),
    ]);
    return { inbox: waitingCount(items, view), board: needsYouTotal(items, null), dot: count, items, cards, news: view.rows.filter((row) => row.tab === "info" && row.unread).length };
  };
  const answer = () => {
    store.patchMessage(atlas.threadId, asked.id, { card: { ...asked.card!, answered: "answer", answeredText: "A" } });
    delete activity[atlas.threadId];
  };
  /** A run that waits for an answer, asked by the run's bot or by the bot of a workflow step in a chat of its own. */
  const waitingRun = (asker: "run" | "step") => {
    const own = store.createTask(atlas.id, "Flow", false)!;
    const cleo = store.createBot({ name: "Cleo" });
    const step = store.createTask(cleo.id, "Flow step", false)!;
    for (const [bot, task] of [[atlas, own], [cleo, step]] as const) store.patchTask(bot.id, task.threadId, { routineRunId: "r2" });
    const threadId = asker === "run" ? own.threadId : step.threadId;
    store.appendMessage(threadId, { role: "bot", kind: "options", at: NOW - 500, card: { title: "Send it?", subtitle: "", options: ["A", "B"], requestType: "question", requestId: "q2" } });
    activity[threadId] = "waiting-on-you";
    runs.push({ id: "r2", routineId: "flow", routineName: "Flow", botId: atlas.id, status: "waiting", attention: "Send it?", manual: false, scheduledFor: NOW - 8_000, waitingSince: NOW - 500, threadId: own.threadId, stepThreads: { [step.threadId]: {} } });
    return { threadId, botId: asker === "run" ? atlas.id : cleo.id };
  };
  /** A tracked conversation whose newest message is from then. */
  const tracked = (since: number) => {
    const { threadId } = store.createTask(atlas.id, "Price list", false)!;
    quietSince[threadId] = since;
    return { threadId, moves: () => { quietSince[threadId] = NOW; } };
  };
  /** The Board as an app that knows goal cards reads it. */
  const goals = async () => (await get<BoardView>("/api/board?goals=1")).cards;
  return { atlas, refresh, answer, waitingRun, goals, tracked, closeCard: (id: string) => closed.set(id, { at: NOW, by: { kind: "person", name: "R" } }) };
}

const column = (cards: BoardCard[], id: BoardCard["column"]) => cardsIn(cards, id).map((card) => card.id);

it("gives the Inbox, the Board and a place's dot one number, which one answer lowers everywhere after one refresh", async () => {
  const { atlas, refresh, answer } = place();
  const before = await refresh();
  expect(before).toMatchObject({ inbox: 3, board: 3, dot: 3, news: 1 });
  expect(before.items.map((item) => item.kind)).toEqual(["question", "failed-handoff", "failed-run"]);
  expect(column(before.cards, "needs-you").sort()).toEqual(["handoff:h1", "routine:r1", `thread:${atlas.threadId}`]);
  expect(column(before.cards, "todo"), "a todo with no bot waits in To do").toEqual(["todo:t1"]);

  answer();
  const after = await refresh();
  expect(after).toMatchObject({ inbox: 2, board: 2, dot: 2, news: 1 });
  expect(column(after.cards, "needs-you").sort()).toEqual(["handoff:h1", "routine:r1"]);
});

it.each(["run", "step"] as const)("counts one question of a waiting run once, and its card opens the chat that asks (%s)", async (asker) => {
  const { refresh, waitingRun } = place();
  const asked = waitingRun(asker);
  const after = await refresh();
  expect(after).toMatchObject({ inbox: 4, board: 4, dot: 4 });
  expect(after.cards.find((card) => card.id === "routine:r2")).toMatchObject({ column: "needs-you", ...asked });
});

it.each(["moves", "dismissed"] as const)("counts stuck work once everywhere until it %s", async (how) => {
  const { refresh, tracked, closeCard } = place();
  const work = tracked(NOW - BOARD_STUCK_MS);
  const before = await refresh();
  expect(before).toMatchObject({ inbox: 4, board: 4, dot: 4 });
  expect(before.items.filter((item) => item.kind === "stuck")).toMatchObject([{ threadId: work.threadId }]);
  expect(column(before.cards, "needs-you")).toHaveLength(4);
  if (how === "moves") work.moves();
  else closeCard(`thread:${work.threadId}`);
  const after = await refresh();
  expect(after).toMatchObject({ inbox: 3, board: 3, dot: 3 });
  expect(column(after.cards, how === "moves" ? "working" : "done")).toContain(`thread:${work.threadId}`);
});

it("keeps the number the same when the hand-offs of a goal share one card, and counts the questions of its parts", async () => {
  const { atlas, refresh, answer, goals } = place();
  const before = await refresh();
  expect(before).toMatchObject({ inbox: 3, board: 3, dot: 3 });
  const cards = await goals();
  const parts = cards.filter((card) => card.parentCardId === "goal:h0" && card.column === "needs-you").map((card) => card.id).sort();
  expect(parts, "the failed hand-off and the conversation's question").toEqual(["handoff:h1", `thread:${atlas.threadId}`]);
  expect(column(cards.filter((card) => !card.parentCardId), "needs-you").sort()).toEqual(["goal:h0", "routine:r1"]);
  expect(column(cards.filter((card) => card.kind !== "goal"), "needs-you")).toHaveLength(before.board);

  answer();
  expect(await refresh()).toMatchObject({ inbox: 2, board: 2, dot: 2 });
  expect(column((await goals()).filter((card) => card.kind !== "goal"), "needs-you")).toHaveLength(2);
});
