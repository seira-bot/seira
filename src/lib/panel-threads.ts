import { endedOnFailure } from "@/lib/mascot";
import { roomThreadQueue, roomThreadSpeakerId, roomThreadWorking } from "@/lib/room-threads";
import { localizedTaskTitle } from "@/lib/task-title";
import { t } from "@/lib/i18n";
import { cachedRecentMessages } from "@/lib/thread-recent-messages";
import { needsYou, panelSection, threadStatus, type PanelSection, type ThreadStatus } from "@/lib/thread-status";
import { visibleMessages } from "@/state/snapshot-navigation";
import { currentTaskBot, type AppState, type Bot, type Group, type InstanceInfo, type Message, type ThreadTarget } from "@/state/store";
import { threadRecency } from "@/components/SidebarThreadRow";
import { groupPreview, lastLine, lastPreviewable } from "@/components/sidebar-preview";
import { isSnoozed } from "../../shared/wire";

export interface PanelThread {
  threadId: string;
  title: string;
  status: ThreadStatus;
  section: PanelSection;
  unread: boolean;
  /** False while the thread's messages are not known: a failure shows only in them. */
  unreadAnswer: boolean;
  pinned: boolean;
  at: number;
  current: boolean;
}

export interface PanelStatusCounts {
  running: number;
  waiting: number;
  failed: number;
}

export interface PanelThreadContext {
  bots: readonly Bot[];
  pendingQueued?: AppState["pendingQueued"];
  /** The newest messages of a thread, when known; the open thread's come from the chat. */
  messagesOf?: (threadId: string) => readonly Message[] | undefined;
}

interface RowTask {
  threadId: string;
  title: string;
  createdAt: number;
  updatedAt?: number;
  archivedAt?: number;
  snoozedUntil?: number;
  pinned?: boolean;
  unread?: boolean;
  activity?: string;
  busy?: boolean;
  waitingForTeammates?: boolean;
  routineRunId?: string;
  openedBy?: { burstId?: unknown };
  closedBy?: unknown;
}

const isRoom = (owner: Bot | Group): owner is Group => "memberIds" in owner;

export const shownThreadId = (owner: Bot | Group): string => owner.switchingTo ?? owner.threadId;

export function ownerTasks(owner: Bot | Group): RowTask[] {
  const tasks: RowTask[] = owner.tasks ?? [{ threadId: owner.threadId, title: isRoom(owner) ? owner.name : t("task.newShort"), createdAt: isRoom(owner) ? owner.createdAt ?? 0 : 0 }];
  return tasks.filter((task) => !task.routineRunId && !task.openedBy?.burstId);
}

export function openMessages(owner: Bot | Group): readonly Message[] {
  return isRoom(owner) ? owner.messages : visibleMessages(owner);
}

function knownMessages(owner: Bot | Group, tasks: readonly RowTask[]): (threadId: string) => readonly Message[] | undefined {
  const shown = shownThreadId(owner);
  return (threadId) => {
    if (threadId === shown) return openMessages(owner);
    const task = tasks.find((candidate) => candidate.threadId === threadId);
    return task && cachedRecentMessages(task);
  };
}

/** The one status predicate: pane 2's rows, Activity and pane 1's counts all read a thread's state from here. */
export function panelThreadStatus(owner: Bot | Group, task: RowTask, context: PanelThreadContext, messages: readonly Message[] | undefined): ThreadStatus {
  const room = isRoom(owner) ? owner : null;
  const speakerId = room ? roomThreadSpeakerId(room, task.threadId) : null;
  const speakerWaits = Boolean(speakerId) && context.bots.find((candidate) => candidate.id === speakerId)?.activity === "waiting-on-you";
  const roomWorking = room ? roomThreadWorking(room, task.threadId) : false;
  const queued = room ? roomThreadQueue(room, task.threadId).length > 0 : Boolean(context.pendingQueued?.[task.threadId]?.length);
  return threadStatus({
    waiting: speakerWaits || task.activity === "waiting-on-you",
    running: roomWorking || Boolean(task.busy) || task.activity === "working" || task.waitingForTeammates === true,
    queued,
    failed: endedOnFailure(messages as Message[] | undefined),
    closed: Boolean(task.closedBy),
  });
}

/** Every thread of one bot or room that pane 2 lists, each in its section, newest first. */
export function panelThreads(owner: Bot | Group, context: PanelThreadContext): PanelThread[] {
  const shown = shownThreadId(owner);
  const tasks = ownerTasks(owner);
  const messagesOf = context.messagesOf ?? knownMessages(owner, tasks);
  return tasks
    .map((task) => {
      const messages = messagesOf(task.threadId);
      const status = panelThreadStatus(owner, task, context, messages);
      const newest = lastPreviewable(messages);
      return {
        threadId: task.threadId,
        title: localizedTaskTitle(task.title),
        status,
        section: panelSection({ archived: task.archivedAt !== undefined, snoozed: isSnoozed(task), pinned: task.pinned === true, status }),
        unread: task.unread === true,
        unreadAnswer: task.unread === true && (status === "idle" || status === "closed") && newest !== undefined && newest.role !== "user",
        pinned: task.pinned === true,
        at: threadRecency(task),
        current: task.threadId === shown,
      };
    })
    .sort((a, b) => b.at - a.at);
}

/** The thread's newest line as "Speaker: text", or empty while its messages are not known. */
export function panelThreadPreview(owner: Bot | Group, threadId: string, messages: readonly Message[] | undefined, bots: Bot[], instances: InstanceInfo[]): string {
  if (!messages) return "";
  if (isRoom(owner)) return groupPreview({ ...owner, threadId, messages: [...messages], working: false, busyBotId: undefined, queue: [] }, bots, instances, false);
  const text = lastLine(currentTaskBot(owner, threadId), [...messages], instances, false);
  if (!text) return "";
  return lastPreviewable(messages)?.role === "user" ? t("sidebar.preview.you", { text }) : `${owner.name}: ${text}`;
}

/** What Panel mode's Activity and Recent lists show, across visible bots and rooms. */
export function panelActivity(bots: readonly Bot[], groups: readonly Group[], opened: readonly ThreadTarget[], context: Omit<PanelThreadContext, "bots"> = {}) {
  const owners = [...bots.filter((bot) => !bot.hidden), ...groups];
  const rows = owners.flatMap((owner) =>
    panelThreads(owner, { ...context, bots }).map((row) => ({ ...row, botId: owner.id, ownerName: owner.name })),
  );
  // Filter by status, not by section: a pinned thread that waits on you still needs you. Archived and snoozed threads stay out.
  const activity = rows
    .filter((row) => needsYou(row.status) && row.section !== "archived" && row.section !== "snoozed")
    .sort((a, b) => b.at - a.at);
  // Recent history is already unique by owner and thread, so each target matches at most one row.
  const recent = opened.flatMap(({ botId, threadId }) => {
    const match = rows.find((row) => row.botId === botId && row.threadId === threadId);
    return match && match.section !== "archived" && match.status !== "closed" ? [match] : [];
  });
  return { activity, recent };
}

/** How many of a bot's or room's listed threads run, wait on you or failed: the counts pane 1 shows. */
export function panelStatusCounts(owner: Bot | Group, bots: readonly Bot[], pendingQueued?: AppState["pendingQueued"]): PanelStatusCounts {
  const counts: PanelStatusCounts = { running: 0, waiting: 0, failed: 0 };
  for (const row of panelThreads(owner, { bots, pendingQueued })) {
    if (row.section === "archived" || row.section === "snoozed") continue;
    if (row.status === "running" || row.status === "waiting" || row.status === "failed") counts[row.status] += 1;
  }
  return counts;
}
