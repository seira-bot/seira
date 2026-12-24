import { z } from "zod";
import { atLeast } from "../../shared/bot-access.ts";
import { BOARD_CLOSE_REASON_CHARS, type BoardCard, type BoardColumn } from "../../shared/board.ts";
import { startRunVisible, type VisibleSet } from "../bot-visibility.ts";
import { boardView, waitingCards, withStatusLines, type BoardSources, type BoardViewer } from "../board.ts";
import type { BoardClosures } from "../board-closed.ts";
import { TodoError } from "../host/todos-host.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";
import type { TodoActions } from "./todos.ts";

export interface BoardRouteDeps {
  sources: () => BoardSources;
  visibleFor: (auth: RequestAuth) => VisibleSet;
  closures: BoardClosures;
  closerName: (auth: RequestAuth) => string;
  /** Moves a todo to Done by hand; the Board keeps no closure record for a todo card. */
  closeTodo?: (todoId: string, by: { kind: "person"; name: string }, reason?: string) => void;
  /** Why this person may not change a todo (on a Cloud a person changes only the todos they wrote); null when they may. */
  todoRefusal?: (auth: RequestAuth, todoId: string) => string | null;
  /** Whether this person may read a todo (on a personal Cloud a guest reads only their own). Absent: yes. A todo card
   * this person may not read is left out, and its close gets 404. */
  todoReadable?: (auth: RequestAuth, todoId: string) => boolean;
  /** Starts a todo or puts it back in its queue, with the checks of the todo routes. */
  todoActions: TodoActions;
  /** Security invariant: a member of a shared desktop has no Board, so no owner's work reaches them. This is why they may
   * not close a card, else null. They read an empty Board. */
  memberRefusal?: (auth: RequestAuth) => string | null;
  /** Starts or closes a hand-off that waited for one that was not done, with the checks of a tap on its question card. */
  decideBlocked?: (auth: RequestAuth, assignmentId: string, action: "start" | "close") => Promise<{ ok: true } | { ok: false; status: number; error: string }>;
  now?: () => number;
}

const NO_WORK: BoardSources = { handoffs: () => [], threads: [], runs: () => [], routines: () => [] };

const closeBody = z.object({ cardId: z.string().min(1).max(200), reason: z.string().max(BOARD_CLOSE_REASON_CHARS).optional() });

const moveBody = z.object({ cardId: z.string().min(1).max(200), column: z.enum(["todo", "working", "needs-you", "done"]), reason: z.string().max(BOARD_CLOSE_REASON_CHARS).optional() });

/** A hand-off that waits for one that was not done: only a person starts or closes it. */
const isBlockedCard = (card: BoardCard): boolean => card.kind === "handoff" && card.state === "needs-input" && card.waitsFor !== undefined;

/** What moving a card by hand does, or why it may not move. A column follows from the state of the work, so a move can only
 * run an action that changes that state. */
function moveOf(card: BoardCard, column: BoardColumn): { action: "close" | "start" | "queue" } | { refusal: string } {
  if (card.column === column) return { refusal: "the card is already in that column" };
  if (column === "needs-you") return { refusal: "only a bot can move a card to Needs you" };
  if (column === "done") return card.column === "needs-you" ? { action: "close" } : { refusal: "only a card in Needs you can be moved to Done" };
  if (column === "working" && isBlockedCard(card)) return { action: "start" };
  if (card.kind !== "todo" || !card.todoId) return { refusal: "only its bot can move this card there" };
  if (card.routineId) return { refusal: "a repeating todo starts at its set time" };
  if (column === "working") {
    if (card.column !== "todo") return { refusal: "only a todo in To do can start" };
    return card.botId ? { action: "start" } : { refusal: "give the todo to a bot first" };
  }
  return card.column === "done" ? { action: "queue" } : { refusal: "only a finished todo can go back to To do" };
}

const viewerOf = (deps: BoardRouteDeps, visible: VisibleSet, auth: RequestAuth): BoardViewer => ({
  thread: (threadId) => visible.thread(threadId),
  bot: (botId) => visible.bot(botId),
  audience: (audience) => visible.shows(audience),
  routine: (run) => startRunVisible(run, visible),
  ...(deps.todoReadable ? { todo: (todoId: string) => deps.todoReadable!(auth, todoId) } : {}),
});

const viewOf = (deps: BoardRouteDeps, visible: VisibleSet, auth: RequestAuth, sources = deps.sources(), options?: { goals: boolean }) =>
  boardView({ ...sources, closed: (cardId) => deps.closures.get(cardId) }, viewerOf(deps, visible, auth), deps.now?.() ?? Date.now(), options);

/** The conversations and todos that wait on the person on this viewer's Board; none for someone without a Board. */
export const waitingCardsFor = (deps: BoardRouteDeps, auth: RequestAuth): BoardCard[] =>
  (deps.memberRefusal?.(auth) ?? null) !== null ? [] : waitingCards(viewOf(deps, deps.visibleFor(auth), auth));

/** GET /api/board: every open or recently finished piece of work this viewer may see, as cards in four columns.
 * With `?goals=1` the hand-offs of one goal also have a parent card.
 * POST /api/board/close: move one of the viewer's Needs you cards to Done.
 * POST /api/board/move {cardId, column, reason?}: the same for `done`; a todo in To do starts with `working`; a finished
 * todo goes back to its bot's queue with `todo`; a hand-off that waits for one that was not done starts with `working`.
 * Every other move gets 409. */
export function createBoardRoutes(deps: BoardRouteDeps): RouteHandler {
  const view = (visible: VisibleSet, auth: RequestAuth) => viewOf(deps, visible, auth);
  const decide = async (auth: RequestAuth, card: BoardCard, action: "start" | "close"): Promise<{ status: number; error: string } | null> => {
    const answer = await deps.decideBlocked?.(auth, card.id.slice("handoff:".length), action) ?? { ok: false, status: 409, error: "this card cannot change here" };
    return answer.ok ? null : { status: answer.status, error: answer.error };
  };
  /** Moves a Needs you card to Done; its error, or null once it moved. */
  const close = async (visible: VisibleSet, auth: RequestAuth, card: BoardCard, reason: string | undefined): Promise<{ status: number; error: string } | null> => {
    if (card.column !== "needs-you") return { status: 409, error: "only a card in Needs you can be moved to Done" };
    if (!atLeast(visible.level(card.botId), "chat")) return { status: 403, error: "you cannot chat with this card's bot" };
    if (card.kind === "todo" && card.todoId) {
      const refusal = deps.todoRefusal?.(auth, card.todoId);
      if (refusal) return { status: 403, error: refusal };
    }
    if (isBlockedCard(card)) return decide(auth, card, "close");
    const by = { kind: "person" as const, name: deps.closerName(auth) };
    if (card.kind === "todo" && card.todoId && deps.closeTodo) deps.closeTodo(card.todoId, by, reason);
    else deps.closures.close(card.id, by, reason);
    return null;
  };
  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    if (path !== "/api/board" && path !== "/api/board/close" && path !== "/api/board/move") return PASS;
    const memberRefused = deps.memberRefusal?.(auth) ?? null;
    if (memberRefused !== null) {
      return path === "/api/board" && method === "GET" ? json(res, 200, boardView(NO_WORK, viewerOf(deps, deps.visibleFor(auth), auth), deps.now?.() ?? Date.now())) : json(res, 403, { error: memberRefused });
    }
    if (path === "/api/board/close") {
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      const parsed = closeBody.safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "cardId is required and reason is at most 200 characters" });
      const visible = deps.visibleFor(auth);
      const card = view(visible, auth).cards.find((candidate) => candidate.id === parsed.data.cardId);
      if (!card) return json(res, 404, { error: "no such card" });
      const failed = await close(visible, auth, card, parsed.data.reason);
      return failed ? json(res, failed.status, { error: failed.error }) : json(res, 200, { ok: true });
    }
    if (path === "/api/board/move") {
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      const parsed = moveBody.safeParse(await readBody(req));
      if (!parsed.success) return json(res, 400, { error: "cardId and a column of the Board are required, and reason is at most 200 characters" });
      const { cardId, column, reason } = parsed.data;
      if (reason !== undefined && column !== "done") return json(res, 400, { error: "a reason goes only with a move to Done" });
      const visible = deps.visibleFor(auth);
      const card = view(visible, auth).cards.find((candidate) => candidate.id === cardId);
      if (!card) return json(res, 404, { error: "no such card" });
      const move = moveOf(card, column);
      if ("refusal" in move) return json(res, 409, { error: move.refusal });
      if (move.action === "close") {
        const failed = await close(visible, auth, card, reason);
        return failed ? json(res, failed.status, { error: failed.error }) : json(res, 200, { ok: true });
      }
      if (move.action === "start" && isBlockedCard(card)) {
        if (!atLeast(visible.level(card.botId), "chat")) return json(res, 403, { error: "you cannot chat with this card's bot" });
        const failed = await decide(auth, card, "start");
        return failed ? json(res, failed.status, { error: failed.error }) : json(res, 200, { ok: true });
      }
      try {
        if (move.action === "start") await deps.todoActions.start(auth, card.todoId!);
        else deps.todoActions.change(auth, card.todoId!, { status: "queued" });
      } catch (error) {
        if (error instanceof TodoError) return json(res, error.status, { error: error.message });
        throw error;
      }
      return json(res, 200, { ok: true });
    }
    if (method !== "GET") return json(res, 405, { error: "method not allowed" });
    const sources = deps.sources();
    return json(res, 200, withStatusLines(viewOf(deps, deps.visibleFor(auth), auth, sources, { goals: url.searchParams.get("goals") === "1" }), sources.progress));
  };
}
