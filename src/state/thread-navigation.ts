import { lastThreadOf } from "@/lib/last-thread";
import { notificationTrayPinned } from "@/lib/notification-preferences";
import type { Action, AppState } from "./store";
import { openOwnTeamChat, teamChats } from "./team-chats";
import { teamThreadToOpen } from "./team-side";

interface NotificationThreadOwner {
  id: string;
  threadId: string;
  mainThreadId?: string;
  switchingTo?: string;
  tasks?: Array<RowThread>;
}

type RowThread = { threadId: string; activity?: string; unread?: boolean; busy?: boolean; routineRunId?: unknown; archivedAt?: unknown; openedBy?: { burstId?: unknown }; closedBy?: unknown; updatedAt?: number; createdAt?: number };

interface NotificationRoutingState {
  bots: NotificationThreadOwner[];
  groups: NotificationThreadOwner[];
}

export function visibleNotificationThread(
  state: NotificationRoutingState & Pick<AppState, "activeView" | "selectedId" | "forkPanel">,
  threadId?: string,
): string | null {
  if (state.activeView !== "chat") return null;
  if (threadId && state.forkPanel?.threadId === threadId && state.forkPanel.ownerId === state.selectedId) return threadId;
  return (
    state.bots.find((candidate) => candidate.id === state.selectedId)?.threadId ??
    state.groups.find((candidate) => candidate.id === state.selectedId)?.threadId ??
    null
  );
}

export function botOpensTo(bot: Pick<NotificationThreadOwner, "threadId" | "mainThreadId" | "tasks">, threadsShown: boolean): string {
  return !threadsShown && bot.mainThreadId && bot.tasks?.some((task) => task.threadId === bot.mainThreadId)
    ? bot.mainThreadId : bot.threadId;
}

export function awayFromMainThread(bot: Pick<NotificationThreadOwner, "threadId" | "mainThreadId" | "tasks">, threadsShown: boolean): boolean {
  return !threadsShown && botOpensTo(bot, false) !== bot.threadId;
}

/** On a team's Cloud, the bot's conversation on the side the sidebar shows: the person's own with it under "Just me", its
 * shared chat under "Team". */
export function openBot(
  dispatch: (action: Action) => void,
  bot: Pick<NotificationThreadOwner, "id" | "threadId" | "mainThreadId" | "tasks"> & { yourAccess?: string },
  threadsShown: boolean,
) {
  const shared = teamThreadToOpen(bot, teamChats());
  if (shared) return openBotThread(dispatch, bot, shared, threadsShown);
  if (openOwnTeamChat(dispatch, bot, (threadId) => openBotThread(dispatch, bot, threadId, threadsShown))) return;
  if (!bot.threadId) return openOwnChat(dispatch, bot, threadsShown);
  const opened = botOpensTo(bot, threadsShown);
  if (opened === bot.threadId) dispatch({ type: "select", id: bot.id });
  else openBotThread(dispatch, bot, opened, threadsShown);
}

/** A bot the server sends with no selected conversation, as on a shared computer to a member when it is someone else's:
 * the person's newest open conversation with it, else a new one of their own. */
function openOwnChat(dispatch: (action: Action) => void, bot: Pick<NotificationThreadOwner, "id" | "threadId" | "tasks"> & { yourAccess?: string }, threadsShown: boolean) {
  const stamp = (task: RowThread) => task.updatedAt ?? task.createdAt ?? 0;
  const newest = (bot.tasks ?? []).filter((task) => !task.routineRunId && task.archivedAt === undefined).sort((a, b) => stamp(b) - stamp(a))[0];
  if (newest) openBotThread(dispatch, bot, newest.threadId, threadsShown);
  else if (bot.yourAccess === "view") dispatch({ type: "select", id: bot.id });
  else dispatch({ type: "newTask", botId: bot.id });
}

const markRank = (task: RowThread): number | null => {
  if (task.routineRunId) return null;
  if (task.activity === "waiting-on-you") return 0;
  if (task.archivedAt !== undefined) return null;
  if (task.unread) return 1;
  return task.busy || task.activity === "working" ? 2 : null;
};

const markedTasks = (bot: Pick<NotificationThreadOwner, "threadId" | "mainThreadId" | "tasks">, threadsShown: boolean, except?: string) => {
  const home = botOpensTo(bot, threadsShown);
  const stamp = (task: RowThread) => task.updatedAt ?? task.createdAt ?? 0;
  return (bot.tasks ?? []).flatMap((task) => { const rank = markRank(task); return rank === null || task.threadId === except ? [] : [{ task, rank }]; })
    .sort((a, b) => a.rank - b.rank || Number(b.task.threadId === home) - Number(a.task.threadId === home) || stamp(b.task) - stamp(a.task));
};

/** The thread a bot's badge is about: what waits on the person, then an unread reply, then work under way. The thread the
 * bot opens to wins a tie, then the newest. `except` is the thread already on screen. Null when nothing is marked. */
export function markedThread(bot: Pick<NotificationThreadOwner, "threadId" | "mainThreadId" | "tasks">, threadsShown: boolean, except?: string): string | null {
  return markedTasks(bot, threadsShown, except)[0]?.task.threadId ?? null;
}

/** What a bot's badge shows: how many threads wait on the person, hold an unread reply or are working, apart from the one on
 * screen; the thread a click on it opens; and whether that thread waits on the person. */
export function botMarks(bot: Pick<NotificationThreadOwner, "threadId" | "mainThreadId" | "tasks">, except?: string): { count: number; thread: string | null; waiting: boolean } {
  const marked = markedTasks(bot, true, except);
  return { count: marked.length, thread: marked[0]?.task.threadId ?? null, waiting: marked[0]?.rank === 0 };
}

/** The thread a bot's chat shows now, or null while the bot is not the chat on screen. */
export function shownBotThread(bot: Pick<NotificationThreadOwner, "threadId" | "switchingTo">, onScreen: boolean): string | undefined {
  return onScreen ? bot.switchingTo ?? bot.threadId : undefined;
}

/** The bot or room chat on screen and the thread it shows, for the device's memory of where the person left off. */
export function chatOnScreen(state: NotificationRoutingState & Pick<AppState, "activeView" | "selectedId">): { ownerId: string; threadId: string } | null {
  if (state.activeView !== "chat") return null;
  const owner = state.bots.find((candidate) => candidate.id === state.selectedId) ?? state.groups.find((candidate) => candidate.id === state.selectedId);
  const threadId = owner && (owner.switchingTo ?? owner.threadId);
  return owner && threadId ? { ownerId: owner.id, threadId } : null;
}

/** A thread the sidebar lists and a click may return to: no routine run, burst thread, thread a bot closed, or archived thread. */
export const isListedThread = (task: RowThread): boolean => !task.routineRunId && !task.openedBy?.burstId && !task.closedBy && task.archivedAt === undefined;

/** A click on a bot's row or tile opens the thread the person last had open with it on this device, so one click always
 * lands in one place. With none to return to, the bot as ever. Every other way into a bot is `openBot`. On a team a bot's
 * row is the person's own chat. */
export function openBotRow(
  dispatch: (action: Action) => void,
  bot: Pick<NotificationThreadOwner, "id" | "threadId" | "mainThreadId" | "tasks"> & { yourAccess?: string },
  threadsShown: boolean,
) {
  const remembered = teamChats() ? undefined : lastThreadOf(bot.id);
  const back = remembered && bot.threadId && (remembered === bot.threadId || bot.tasks?.some((task) => task.threadId === remembered && isListedThread(task))) ? remembered : null;
  if (!back || back === botOpensTo(bot, threadsShown)) return openBot(dispatch, bot, threadsShown);
  if (back === bot.threadId) dispatch({ type: "select", id: bot.id });
  else openBotThread(dispatch, bot, back, threadsShown);
}

/** The switch alone selects the bot, so the thread left behind keeps its unread mark. */
export function openBotThread(
  dispatch: (action: Action) => void,
  bot: Pick<NotificationThreadOwner, "id" | "threadId">,
  threadId: string,
  _threadsShown: boolean,
) {
  if (threadId === bot.threadId) dispatch({ type: "select", id: bot.id });
  dispatch({ type: "switchTask", botId: bot.id, threadId });
}

/** The one way into a thread of a room: the room, then the thread when the room does not show it. Only that thread is
 * read, never the one the room had open. With no thread, the room as it is. */
export function roomThreadActions(room: Pick<NotificationThreadOwner, "id" | "threadId" | "switchingTo">, threadId?: string): Action[] {
  if (!threadId) return [{ type: "select", id: room.id }];
  const select: Action = { type: "select", id: room.id, thread: threadId };
  return room.switchingTo || room.threadId !== threadId ? [select, { type: "switchGroupTask", groupId: room.id, threadId }] : [select];
}

/** A click on a room's row in the Panel layout opens the thread last open there on this device, while the room still has it. */
export function openRoomRow(dispatch: (action: Action) => void, room: { id: string; threadId: string; switchingTo?: string; tasks?: Array<RowThread> }) {
  const remembered = lastThreadOf(room.id);
  // During a pending switch the room will not keep showing its current thread, so a remembered target stays named.
  const back = remembered && (remembered !== room.threadId || room.switchingTo) && room.tasks?.some((task) => task.threadId === remembered && isListedThread(task)) ? remembered : undefined;
  roomThreadActions(room, back).forEach((action) => dispatch(action));
}

/** A hand-off's chip for work in a room: the thread it names while the room still has it, else the room. */
export function openRoomThread(dispatch: (action: Action) => void, comm: { groupId: string; threadId?: string }, groups: readonly NotificationThreadOwner[]) {
  const room = groups.find((candidate) => candidate.id === comm.groupId);
  if (!room) return dispatch({ type: "select", id: comm.groupId });
  const named = comm.threadId && room.tasks?.some((task) => task.threadId === comm.threadId) ? comm.threadId : undefined;
  roomThreadActions(room, named).forEach((action) => dispatch(action));
}

export interface ThreadTarget {
  botId: string;
  threadId: string;
}

interface ThreadOpeningState extends NotificationRoutingState {
  bots: Array<NotificationThreadOwner & { name: string }>;
}

/** The one way a click on a bot's message reaches its thread, wherever the thread is and whoever started it: a room's, or
 * any bot's own. A thread that is gone says so on its bot, never silently on some other chat. */
export function openThread(
  dispatch: (action: Action) => void,
  target: ThreadTarget,
  state: ThreadOpeningState,
  threadsShown: boolean,
): boolean {
  const owns = (owner: NotificationThreadOwner) =>
    owner.threadId === target.threadId || (owner.tasks ?? []).some((task) => task.threadId === target.threadId);
  // A room notification carries the asker bot with the room's thread id; switching the bot to it would 404.
  const named = state.bots.find((candidate) => candidate.id === target.botId);
  const namedOwner = named && owns(named) ? named : undefined;
  const namedGroup = state.groups.find((candidate) => candidate.id === target.botId && owns(candidate));
  const group = namedGroup ?? (namedOwner ? undefined : state.groups.find(owns));
  const owner = group ? undefined : namedOwner ?? state.bots.find(owns);
  if (group) roomThreadActions(group, target.threadId).forEach((action) => dispatch(action));
  else if (owner) openBotThread(dispatch, owner, target.threadId, threadsShown);
  else if (named) openBot(dispatch, named, threadsShown);
  dispatch({ type: "revealThread", threadId: target.threadId });
  if (group || owner) return true;
  dispatch({ type: "notice", notice: { kind: "thread-gone", botName: named?.name ?? null } });
  return false;
}

type NotificationTray = Pick<AppState, "notificationsOpen" | "notificationsPinned">;

export function closeUnpinnedTray<T extends NotificationTray>(state: T): T {
  return state.notificationsOpen && !state.notificationsPinned ? { ...state, notificationsOpen: false } : state;
}

/** Opening the chat already on screen is not leaving it. */
export function closeTrayUnlessShown(state: AppState, id: string, threadId: string): AppState {
  const chat = [...state.bots, ...state.groups].find((candidate) => candidate.id === id);
  const shownThreadId = chat && "switchingTo" in chat ? chat.switchingTo ?? chat.threadId : chat?.threadId;
  const shown = state.activeView === "chat" && id === state.selectedId && shownThreadId === threadId;
  return shown ? state : closeUnpinnedTray(state);
}

export function withRememberedTrayPin<T extends NotificationTray>(state: T): T {
  return notificationTrayPinned() ? { ...state, notificationsPinned: true } : state;
}
