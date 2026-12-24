// The parent cards of the Board: the hand-offs of one goal under one card.
import { BOARD_STATUS_CHARS, type BoardCard, type BoardColumn } from "../shared/board.ts";
import { plain, plainTitle, type BoardSources, type BoardViewer, type HandoffRow } from "./board.ts";

/** The most urgent column first: a parent card sits in the first one that a part of it is in. */
const URGENCY: readonly BoardColumn[] = ["needs-you", "working", "todo", "done"];

interface Goal { id: string; parts: BoardCard[]; root?: HandoffRow }

const newest = (cards: readonly BoardCard[]): BoardCard => cards.reduce((best, card) => (card.updatedAt > best.updatedAt ? card : best));

/** The hand-offs by the goal they belong to: a goal run, which has a root for each of its turns, or else the turn that
 * the chain of hand-offs started from. */
function goalsOf(cards: readonly BoardCard[], rows: readonly HandoffRow[], rowOf: BoardSources["handoff"]): Goal[] {
  const byId = new Map(rows.map((row) => [row.id, row]));
  const goals = new Map<string, Goal>();
  for (const card of cards) {
    if (card.kind !== "handoff") continue;
    const rootId = byId.get(card.id.slice("handoff:".length))?.rootId;
    if (!rootId) continue;
    // A root that ended before the Board's window is not in `rows`, though work under it is still open.
    const root = byId.get(rootId) ?? rowOf?.(rootId);
    const id = `goal:${root?.goalRunId ?? rootId}`;
    const goal = goals.get(id) ?? { id, parts: [], root };
    goal.parts.push(card);
    goals.set(id, goal);
  }
  return [...goals.values()];
}

/** The cards with one parent card for each goal. Each part stays in the list and names its parent in `parentCardId`.
 * `cards` holds only what the viewer may see, so a part that they may not see changes nothing on the parent. */
export function withGoalCards(cards: readonly BoardCard[], rows: readonly HandoffRow[], sources: Pick<BoardSources, "handoff" | "goalRun">, viewer: Pick<BoardViewer, "thread" | "bot">): BoardCard[] {
  const parentOf = new Map<string, string>();
  const goals = goalsOf(cards, rows, sources.handoff).map((goal) => ({ ...goal, startedAt: Math.min(...goal.parts.map((part) => part.createdAt)) }));
  // Security invariant: the words, the bot and the conversation of a root come only from a conversation that the viewer may see.
  const seenRoot = (goal: Goal) => (goal.root && viewer.thread(goal.root.threadId) ? goal.root : undefined);
  const newestIn = new Map<string, (typeof goals)[number]>();
  for (const goal of goals) {
    for (const part of goal.parts) parentOf.set(part.id, goal.id);
    const threadId = seenRoot(goal)?.threadId;
    const before = threadId === undefined ? undefined : newestIn.get(threadId);
    if (threadId !== undefined && (!before || goal.startedAt > before.startedAt)) newestIn.set(threadId, goal);
  }
  const parents = goals.map((goal): BoardCard => {
    const root = seenRoot(goal);
    const conversation = root && newestIn.get(root.threadId) === goal ? cards.find((card) => card.id === `thread:${root.threadId}`) : undefined;
    if (conversation) parentOf.set(conversation.id, goal.id);
    // The conversation counts while it asks or its bot works. At rest it leaves the column to the hand-offs, so that a goal
    // whose hand-offs are all done is done.
    const counted = conversation && (conversation.column === "needs-you" || (conversation.column === "working" && !conversation.idle)) ? [...goal.parts, conversation] : goal.parts;
    const run = root?.goalRunId ? sources.goalRun?.(root.threadId, root.goalRunId) : undefined;
    // A goal run works between two hand-offs too, and the Board has no card for a group chat that would say so.
    const working = run?.status === "working";
    const column = URGENCY.find((one) => (working && one === "working") || counted.some((part) => part.column === one))!;
    const there = counted.filter((part) => part.column === column);
    const asking = there.filter((part) => part.question);
    const lead = there.length > 0 ? newest(asking.length > 0 ? asking : there) : undefined;
    const said = lead?.question ?? lead?.error;
    const first = goal.parts.reduce((best, part) => (part.createdAt < best.createdAt ? part : best));
    const botId = run?.coordinatorBotId ?? root?.botId;
    return {
      id: goal.id, kind: "goal", column, state: lead?.state ?? "running",
      title: (root && plainTitle(run?.goal ?? (root.goalRunId ? "" : root.asked ?? ""))) || first.title,
      botId: botId && viewer.bot(botId) ? botId : "",
      ...(lead?.group ? { group: lead.group } : {}),
      ...(root ? { threadId: root.threadId, ...(root.groupId ? { groupId: root.groupId } : {}) } : {}),
      ...(said ? { statusLine: plain(said, BOARD_STATUS_CHARS) } : {}),
      children: { done: goal.parts.filter((part) => part.column === "done").length, total: goal.parts.length },
      createdAt: goal.startedAt, updatedAt: newest(counted).updatedAt,
    };
  });
  return [...parents, ...cards.map((card) => (parentOf.has(card.id) ? { ...card, parentCardId: parentOf.get(card.id)! } : card))];
}
