import { Plus } from "lucide-react";

import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { endedOnFailure } from "@/lib/mascot";
import { roomThreadSpeakerId, roomThreadWorking } from "@/lib/room-threads";
import { localizedTaskTitle } from "@/lib/task-title";
import { useStoreDispatch, useStoreSelector } from "@/state/store-select";
import { visibleMessages } from "@/state/snapshot-navigation";
import { openThread } from "@/state/thread-navigation";
import type { Bot, Group } from "@/state/store";
import { isArchived, threadRecency, threadUpdatedLabel, useRelativeNow } from "./SidebarThreadRow";

export type PanelThreadStatus = "running" | "waiting" | "failed" | "done";

export interface PanelThread {
  threadId: string;
  title: string;
  status: PanelThreadStatus;
  at: number;
  current: boolean;
}

const STATUS_LABEL: Record<PanelThreadStatus, LocaleKey> = {
  running: "panel.status.running",
  waiting: "panel.status.waiting",
  failed: "panel.status.failed",
  done: "panel.status.done",
};

interface RowTask {
  threadId: string;
  title: string;
  createdAt: number;
  updatedAt?: number;
  archivedAt?: number;
  activity?: string;
  busy?: boolean;
  routineRunId?: string;
}

function statusOf(task: Pick<RowTask, "busy" | "activity">, working: boolean, waiting: boolean, failed: boolean): PanelThreadStatus {
  if (waiting || task.activity === "waiting-on-you") return "waiting";
  if (working || task.busy || task.activity === "working") return "running";
  return failed ? "failed" : "done";
}

/** The threads of one bot or room as pane 2 lists them: no routine runs, no archived ones, newest first. */
export function panelThreads(owner: Bot | Group, bots: readonly Bot[]): PanelThread[] {
  const group = "memberIds" in owner ? owner : null;
  const bot = group ? null : (owner as Bot);
  const shown = owner.switchingTo ?? owner.threadId;
  const failedShown = endedOnFailure(group ? group.messages : bot ? visibleMessages(bot) : undefined);
  const tasks: RowTask[] = owner.tasks ?? [{ threadId: owner.threadId, title: group?.name ?? t("task.newShort"), createdAt: group?.createdAt ?? 0 }];
  return tasks
    .filter((task) => !task.routineRunId && !isArchived(task))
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

/** Pane 2 of the Panel layout: the threads of the bot or room chosen in pane 1. */
export function ThreadListPane({ owner }: { owner: Bot | Group }) {
  const bots = useStoreSelector((state) => state.bots);
  const groups = useStoreSelector((state) => state.groups);
  const dispatch = useStoreDispatch();
  const now = useRelativeNow();
  const isRoom = "memberIds" in owner;
  const rows = panelThreads(owner, bots);
  const busy = isRoom && (Boolean(owner.busyBotId) || Boolean(owner.working));
  const open = (threadId: string) => openThread(dispatch, { botId: owner.id, threadId }, { bots, groups }, true);
  return (
    <section data-panel-pane="threads" aria-label={t("panel.threads.aria", { name: owner.name })}
      className="flex h-full w-[280px] shrink-0 flex-col border-r border-ink/[0.07] bg-panel">
      <div className="flex h-12 shrink-0 items-center justify-between gap-2 px-3">
        <h2 className="min-w-0 truncate text-[14px] font-semibold text-ink" title={owner.name}>{owner.name}</h2>
        <button type="button" data-panel-new-thread="" disabled={busy} title={t(busy ? "task.newBusy" : "task.newShort")}
          onClick={() => dispatch(isRoom ? { type: "newGroupTask", groupId: owner.id } : { type: "newTask", botId: owner.id })}
          className="flex h-8 shrink-0 cursor-pointer items-center gap-1.5 rounded-lg px-2 text-[13px] text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus disabled:cursor-not-allowed disabled:opacity-40">
          <Plus size={14} aria-hidden="true" />{t("task.newShort")}
        </button>
      </div>
      <ul className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 pb-2" aria-label={t("panel.threads.aria", { name: owner.name })}>
        {rows.map((row) => (
          <li key={row.threadId}>
            <button type="button" data-panel-thread={row.threadId} data-status={row.status} aria-current={row.current ? "true" : undefined} onClick={() => open(row.threadId)}
              className={cn("flex w-full cursor-pointer flex-col gap-0.5 rounded-lg px-2.5 py-2 text-left focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-focus", row.current ? "bg-raised" : "hover:bg-raised/60")}>
              <span className="truncate text-[13px] leading-5 text-ink">{row.title}</span>
              <span className="flex items-center justify-between gap-2 text-[12px] leading-4 text-ink-secondary">
                <span data-panel-status={row.status} className={cn(row.status === "waiting" && "text-warning", row.status === "running" && "text-success", row.status === "failed" && "text-danger")}>{t(STATUS_LABEL[row.status])}</span>
                <span>{row.at > 0 ? threadUpdatedLabel(row.at, now) : ""}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}
