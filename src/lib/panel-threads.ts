import { endedOnFailure } from "@/lib/mascot";
import { roomThreadSpeakerId, roomThreadWorking } from "@/lib/room-threads";
import { localizedTaskTitle } from "@/lib/task-title";
import { t } from "@/lib/i18n";
import { visibleMessages } from "@/state/snapshot-navigation";
import { isListedThread } from "@/state/thread-navigation";
import type { Bot, Group } from "@/state/store";
import { threadRecency } from "@/components/SidebarThreadRow";

export type PanelThreadStatus = "running" | "waiting" | "failed" | "done";

export interface PanelThread {
  threadId: string;
  title: string;
  status: PanelThreadStatus;
  at: number;
  current: boolean;
}

export type PanelFilter = "all" | "active" | "waiting" | "done";

export const PANEL_FILTERS: readonly PanelFilter[] = ["all", "active", "waiting", "done"];

export interface PanelStatusCounts {
  running: number;
  waiting: number;
  failed: number;
}

interface RowTask {
  threadId: string;
  title: string;
  createdAt: number;
  updatedAt?: number;
  archivedAt?: number;
  activity?: string;
  busy?: boolean;
  routineRunId?: string;
  openedBy?: { burstId?: unknown };
  closedBy?: unknown;
}

function statusOf(task: Pick<RowTask, "busy" | "activity">, working: boolean, waiting: boolean, failed: boolean): PanelThreadStatus {
  if (waiting || task.activity === "waiting-on-you") return "waiting";
  if (working || task.busy || task.activity === "working") return "running";
  return failed ? "failed" : "done";
}

/** The threads of one bot or room as pane 2 lists them: only listed threads, newest first. */
export function panelThreads(owner: Bot | Group, bots: readonly Bot[]): PanelThread[] {
  const group = "memberIds" in owner ? owner : null;
  const bot = group ? null : (owner as Bot);
  const shown = owner.switchingTo ?? owner.threadId;
  const failedShown = endedOnFailure(group ? group.messages : bot ? visibleMessages(bot) : undefined);
  const tasks: RowTask[] = owner.tasks ?? [{ threadId: owner.threadId, title: group?.name ?? t("task.newShort"), createdAt: group?.createdAt ?? 0 }];
  return tasks
    .filter(isListedThread)
    .map((task) => {
      const speakerId = group ? roomThreadSpeakerId(group, task.threadId) : null;
      const waiting = Boolean(speakerId) && bots.find((candidate) => candidate.id === speakerId)?.activity === "waiting-on-you";
      const working = group ? roomThreadWorking(group, task.threadId) : false;
      return {
        threadId: task.threadId,
        title: localizedTaskTitle(task.title),
        status: statusOf(task, working, waiting, failedShown && task.threadId === shown),
        at: threadRecency(task),
        current: task.threadId === shown,
      };
    })
    .sort((a, b) => b.at - a.at);
}

export function panelStatusCounts(owner: Bot | Group, bots: readonly Bot[]): PanelStatusCounts {
  const counts: PanelStatusCounts = { running: 0, waiting: 0, failed: 0 };
  for (const row of panelThreads(owner, bots)) if (row.status !== "done") counts[row.status] += 1;
  return counts;
}

export function matchesPanelFilter(status: PanelThreadStatus, filter: PanelFilter): boolean {
  if (filter === "all") return true;
  if (filter === "active") return status !== "done";
  if (filter === "waiting") return status === "waiting";
  return status === "done";
}

export function panelFilterCounts(rows: readonly PanelThread[]): Record<PanelFilter, number> {
  const counts: Record<PanelFilter, number> = { all: 0, active: 0, waiting: 0, done: 0 };
  for (const row of rows) for (const filter of PANEL_FILTERS) if (matchesPanelFilter(row.status, filter)) counts[filter] += 1;
  return counts;
}

export function filterPanelThreads(rows: readonly PanelThread[], filter: PanelFilter, search: string): PanelThread[] {
  const needle = search.trim().toLowerCase();
  return rows.filter((row) => matchesPanelFilter(row.status, filter) && (!needle || row.title.toLowerCase().includes(needle)));
}
