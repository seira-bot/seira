import type { InboxView } from "../../../shared/inbox";
import type { NotificationLogEntry } from "../../../shared/notification";
import type { NeedsYouItem } from "../../../shared/today";
import { api, type Action, type AppState, type BotAnnouncement, type Group } from "@/state/store";
import { attentionOwnerName, crossBotAttentionThreads, type AttentionThread } from "../SidebarBotActivity";
import { isArchived, threadRecency } from "../SidebarThreadRow";
import { ASKS, SAME_EVENT_MS, nearest } from "./inbox-events";

/** Every conversation with a reply the person has not read, without those that already are under Needs you. */
export function unreadThreads(state: Pick<AppState, "bots" | "groups">, view: InboxView | null, needs: readonly NeedsYouItem[] | null): AttentionThread[] {
  const needed = new Set([
    ...(view?.rows ?? []).flatMap((row) => (row.tab === "needs-you" ? [row.origin?.threadId] : [])),
    ...(needs ?? []).flatMap((item) => (item.kind === "message" ? [] : [item.threadId])),
  ]);
  return crossBotAttentionThreads(state.bots, {}, undefined, state.groups)
    .filter(({ task }) => task.unread === true && task.activity !== "waiting-on-you" && !isArchived(task) && !needed.has(task.threadId));
}

/** Whether a listed line stands for what is unread in this conversation. A line that is done is not listed, so it stands for
 * nothing. The Inbox's own conversation is unread for its lines too, which are listed by themselves. */
function lineCovers(view: InboxView, threadId: string): boolean {
  const listed = view.rows.filter((row) => row.tab !== "done");
  if (view.threadId === threadId) return view.unreadReply === false && listed.length > 0;
  return listed.some((row) => row.origin?.threadId === threadId && (row.beside === "nothing" || row.beside === "more"));
}

/** The unread conversations that get a row of their own, the events beside them, and the conversations that a listed line
 * or event stands for. A reply has one row, and an event that stands for it shows as unread for as long as the reply is. */
export function threadsBesideEvents(threads: readonly AttentionThread[], view: InboxView | null, events: readonly NotificationLogEntry[]): { threads: AttentionThread[]; covered: AttentionThread[]; events: readonly NotificationLogEntry[] } {
  const unread = new Set<string>();
  const shown = threads.filter(({ task }) => !(view?.threadId === task.threadId && view.unreadReply === false && !lineCovers(view, task.threadId)));
  const alone = shown.filter((thread) => {
    if (view && lineCovers(view, thread.task.threadId)) return false;
    const own = events.filter((entry) => entry.threadId === thread.task.threadId);
    const at = threadRecency(thread.task);
    if (own.some((entry) => !entry.read && (entry.kind !== "thread-reply" || Math.abs(entry.at - at) <= SAME_EVENT_MS))) return false;
    const same = nearest(own.filter((entry) => entry.kind !== "thread-reply" && !ASKS.has(entry.kind) && Math.abs(entry.at - at) <= SAME_EVENT_MS), at);
    if (same) unread.add(same.id);
    return !same;
  });
  return { threads: alone, covered: shown.filter((thread) => !alone.includes(thread)), events: unread.size ? events.map((entry) => (unread.has(entry.id) ? { ...entry, read: false } : entry)) : events };
}

/** The bots of these conversations, as the bot filter names them; a group chat belongs to no single bot. */
export const threadBots = (threads: readonly AttentionThread[]): Array<{ botId: string; botName: string }> =>
  threads.flatMap((thread) => (thread.kind === "bot" ? [{ botId: thread.botId, botName: attentionOwnerName(thread) }] : []));

async function readEach(threads: readonly AttentionThread[], dispatch: (action: Action) => void): Promise<void> {
  for (const thread of threads) {
    const path = thread.kind === "bot" ? `/api/bots/${thread.botId}/read` : `/api/groups/${thread.groupId}/read`;
    const answer = await api<{ bot?: BotAnnouncement; group?: Partial<Group> & { id: string } }>(path, { method: "POST", body: JSON.stringify({ threadId: thread.task.threadId }) }).catch(() => null);
    if (answer?.bot) dispatch({ type: "botPatched", bot: answer.bot });
    if (answer?.group) dispatch({ type: "groupPatched", group: answer.group });
  }
}

let reading: Promise<void> | null = null;
/** Marks conversations read one at a time, so a late answer never brings back an older state. A call while one runs joins it. */
export const readThreads = (threads: readonly AttentionThread[], dispatch: (action: Action) => void): Promise<void> =>
  (reading ??= readEach(threads, dispatch).finally(() => { reading = null; }));
