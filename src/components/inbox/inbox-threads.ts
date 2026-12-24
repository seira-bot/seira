import type { InboxRow, InboxView } from "../../../shared/inbox";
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

/** Whether a line is about the newest reply of a conversation: it is still unread, or it came with that reply. */
function lineCovers(row: InboxRow, thread: AttentionThread, inboxThread: string | null): boolean {
  const { threadId } = thread.task;
  return (row.origin?.threadId === threadId || inboxThread === threadId) && (row.unread || threadRecency(thread.task) - row.at <= SAME_EVENT_MS);
}

/** The unread conversations that get a row of their own, and the events beside them. A reply has one row: a line or an
 * event that is already listed stands for it, and such an event shows as unread for as long as the reply is. */
export function threadsBesideEvents(threads: readonly AttentionThread[], view: InboxView | null, events: readonly NotificationLogEntry[]): { threads: AttentionThread[]; events: readonly NotificationLogEntry[] } {
  const unread = new Set<string>();
  const alone = threads.filter((thread) => {
    if (view?.rows.some((row) => lineCovers(row, thread, view.threadId))) return false;
    const own = events.filter((entry) => entry.threadId === thread.task.threadId);
    if (own.some((entry) => !entry.read)) return false;
    const at = threadRecency(thread.task);
    const same = nearest(own.filter((entry) => !ASKS.has(entry.kind) && Math.abs(entry.at - at) <= SAME_EVENT_MS), at);
    if (same) unread.add(same.id);
    return !same;
  });
  return { threads: alone, events: unread.size ? events.map((entry) => (unread.has(entry.id) ? { ...entry, read: false } : entry)) : events };
}

/** The bots of these conversations, as the bot filter names them; a group chat belongs to no single bot. */
export const threadBots = (threads: readonly AttentionThread[]): Array<{ botId: string; botName: string }> =>
  threads.flatMap((thread) => (thread.kind === "bot" ? [{ botId: thread.botId, botName: attentionOwnerName(thread) }] : []));

/** Marks conversations read one at a time, so a late answer never brings back an older state. */
export async function readThreads(threads: readonly AttentionThread[], dispatch: (action: Action) => void): Promise<void> {
  for (const thread of threads) {
    const path = thread.kind === "bot" ? `/api/bots/${thread.botId}/read` : `/api/groups/${thread.groupId}/read`;
    const answer = await api<{ bot?: BotAnnouncement; group?: Partial<Group> & { id: string } }>(path, { method: "POST", body: JSON.stringify({ threadId: thread.task.threadId }) }).catch(() => null);
    if (answer?.bot) dispatch({ type: "botPatched", bot: answer.bot });
    if (answer?.group) dispatch({ type: "groupPatched", group: answer.group });
  }
}
