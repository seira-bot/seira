import { mkdtempSync, rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";

import type { BoardCard, BoardView } from "../../../shared/board";
import type { InboxView } from "../../../shared/inbox";
import type { NeedsYouItem } from "../../../shared/today";
import type { BoardSources } from "../../../server/board";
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
  const activity: Record<string, string> = { [atlas.threadId]: "waiting-on-you" };
  const handoffs = [
    { id: "h0", botId: atlas.id, threadId: atlas.threadId, text: "Launch", createdAt: NOW - 9_000, status: "source", result: "", mode: "work" },
    { id: "h1", parentId: "h0", botId: atlas.id, threadId: work.threadId, text: "Draft the post", createdAt: NOW - 9_000, status: "failed", result: "The page did not load", mode: "work" },
  ] as ReturnType<BoardSources["handoffs"]>;
  const runs = [{ id: "r1", routineId: "weekly", routineName: "Weekly report", botId: atlas.id, status: "failed", manual: false, scheduledFor: NOW - 8_000, finishedAt: NOW - 7_000, error: "Sheet not found" }];
  const todo = { id: "t1", title: "Plan the offsite", status: "open", start: { kind: "free" }, rank: 1, madeBy: { kind: "person", name: "R" }, attempts: 0, depth: 0, createdAt: NOW, updatedAt: NOW };
  const visible = new VisibleSet(store.bots, store.groups, SEES_EVERYTHING);

  const inbox = createPlaceInbox({
    dataDir, store, openCards: openCardRows, live: () => true, viewer: () => ({ kind: "owner" }), sees: () => true, mayAnswer: () => true,
    guestOf: () => null, guestName: () => undefined, handedBy: () => null, send: () => undefined,
  });
  inbox.message(atlas.id, atlas.threadId, "The report is ready.");
  const board: BoardRouteDeps = {
    visibleFor: () => visible, closures: { get: () => undefined, close: () => undefined } as unknown as BoardRouteDeps["closures"], closerName: () => "R", todoActions: {} as BoardRouteDeps["todoActions"],
    sources: () => ({
      handoffs: () => handoffs, runs: () => runs as unknown as ReturnType<BoardSources["runs"]>, todos: () => ({ todos: [todo as never], picker: null }),
      threads: store.tasks(atlas.id).map((task) => ({ botId: atlas.id, task: { threadId: task.threadId, title: task.title, createdAt: task.createdAt, activity: activity[task.threadId] } })),
    }),
  };
  const today: TodayRouteDeps = {
    visibleFor: () => visible, inbox: inbox.waiting, waitingCards: (auth) => waitingCardsFor(board, auth),
    sources: () => ({ bots: store.bots, groups: store.groups, engines: [], parked: [], handoffs: () => handoffs, routines: { listRoutines: () => [], listRuns: () => runs as never } }),
  };
  const routes: RouteHandler[] = [createTodayRoutes(today), createBoardRoutes(board),
    createInboxRoutes({ view: inbox.view, count: (auth) => needsYouCount(today, auth) } as InboxRouteDeps)];
  const get = async <T,>(path: string): Promise<T> => {
    let body: unknown;
    for (const route of routes) {
      await route({ req: {} as IncomingMessage, res: {} as ServerResponse, url: new URL(path, "http://127.0.0.1"), path, method: "GET", auth: AUTH, readBody: async () => ({}),
        json: ((_res: ServerResponse, _status: number, sent: unknown) => { body = sent; }) as RouteContext["json"] });
      if (body !== undefined) return body as T;
    }
    throw new Error(`no route for ${path}`);
  };
  /** One refresh of every reader. */
  const refresh = async () => {
    const [{ items }, view, { count }, { cards }] = await Promise.all([
      get<{ items: NeedsYouItem[] }>("/api/needs-you"), get<InboxView>("/api/inbox"), get<{ count: number }>("/api/inbox/count"), get<BoardView>("/api/board"),
    ]);
    return { inbox: waitingCount(items, view), board: needsYouTotal(items, null), badge: count, items, cards, news: view.rows.filter((row) => row.tab === "info" && row.unread).length };
  };
  const answer = () => {
    store.patchMessage(atlas.threadId, asked.id, { card: { ...asked.card!, answered: "answer", answeredText: "A" } });
    delete activity[atlas.threadId];
  };
  return { atlas, refresh, answer };
}

const column = (cards: BoardCard[], id: BoardCard["column"]) => cardsIn(cards, id).map((card) => card.id);

it("gives the Inbox, the Board and the badge one number, which one answer lowers everywhere after one refresh", async () => {
  const { atlas, refresh, answer } = place();
  const before = await refresh();
  expect(before).toMatchObject({ inbox: 3, board: 3, badge: 3, news: 1 });
  expect(before.items.map((item) => item.kind)).toEqual(["question", "failed-handoff", "failed-run"]);
  expect(column(before.cards, "needs-you").sort()).toEqual(["handoff:h1", "routine:r1", `thread:${atlas.threadId}`]);
  expect(column(before.cards, "todo"), "a todo with no bot waits in To do").toEqual(["todo:t1"]);

  answer();
  const after = await refresh();
  expect(after).toMatchObject({ inbox: 2, board: 2, badge: 2, news: 1 });
  expect(column(after.cards, "needs-you").sort()).toEqual(["handoff:h1", "routine:r1"]);
});
