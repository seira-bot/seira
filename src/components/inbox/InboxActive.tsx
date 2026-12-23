// Under the inbox's lines: what else is going on, each opening where it is. What the person has to fix, and the
// conversations at work, with the pin that keeps them open in the sidebar.
import { useState } from "react";
import { Clock3, Pin, PinOff } from "lucide-react";
import type { InboxView } from "../../../shared/inbox";
import { t } from "@/lib/i18n";
import { openThread, useStore, type ThreadTarget } from "@/state/store";
import { useShowThreads } from "@/lib/thread-preferences";
import { localizedTaskTitle } from "@/lib/task-title";
import { useNeedsYou } from "@/state/needs-you";
import { AttentionThreadRows, crossBotAttentionThreads, type AttentionThread } from "../SidebarBotActivity";
import { NeedsYouLine } from "../TeamOwner";
import { setAttentionPinned, useAttentionPinned } from "./attention-pinned";
import { closeInbox } from "@/state/inbox";
import { inboxFixes } from "./inbox-view";
import { threadForInbox } from "./recent-threads";

function targetOf(entry: AttentionThread): ThreadTarget {
  return { botId: entry.kind === "bot" ? entry.botId : entry.groupId, threadId: entry.task.threadId };
}

function entryKey(entry: AttentionThread): string {
  const { botId, threadId } = targetOf(entry);
  return JSON.stringify([botId, threadId]);
}

export function useInboxActivity(view: InboxView | null, recent: readonly ThreadTarget[], unreadEventThreads: ReadonlySet<string>) {
  const { state, dispatch } = useStore();
  const needs = useNeedsYou();
  const showThreads = useShowThreads();
  const [kept, setKept] = useState<{ order: string[]; opened: Map<string, AttentionThread> }>({ order: [], opened: new Map() });
  const rows = view?.rows ?? [];
  const fixes = inboxFixes(needs, view);
  const asked = new Set([...rows.filter((row) => row.tab === "needs-you").map((row) => row.origin?.threadId), ...fixes.filter((item) => item.kind === "question").map((item) => item.threadId)]);
  const news = new Set(rows.filter((row) => row.tab === "info").map((row) => row.origin?.threadId));
  const atWork = (task: { busy?: boolean; activity?: string; queued?: boolean }) => task.busy === true || task.activity === "working" || task.queued === true;
  const waits = (task: { activity?: string; waitingForTeammates?: boolean }) => task.activity === "waiting-on-you" || task.waitingForTeammates === true;
  const active = crossBotAttentionThreads(state.bots, state.pendingQueued, undefined, state.groups)
    .filter((entry) => !asked.has(entry.task.threadId) && (atWork(entry.task) || (!news.has(entry.task.threadId) && (waits(entry.task) || !unreadEventThreads.has(entry.task.threadId)))));
  const live = new Map(active.map((entry) => [entryKey(entry), entry]));
  const entries = [...new Set([...kept.order, ...live.keys()])].flatMap((key) => {
    const current = live.get(key);
    if (current) return [current];
    const opened = kept.opened.get(key);
    if (!opened || !threadForInbox(state, targetOf(opened))) return [];
    return [{ ...opened, task: { ...opened.task, activity: undefined, unread: false, busy: false, queued: false, waitingForTeammates: false } }];
  });
  const recentRows = recent.flatMap((target) => {
    const current = threadForInbox(state, target);
    if (!current) return [];
    const { owner, task } = current;
    return [{ target, name: owner.name, title: task?.title ? localizedTaskTitle(task.title) : "memberIds" in owner ? owner.name : t("task.newShort") }];
  });
  const open = (target: ThreadTarget) => openThread(dispatch, target, state, showThreads);
  const jump = (entry: AttentionThread) => {
    setKept({ order: entries.map(entryKey), opened: new Map(kept.opened).set(entryKey(entry), entry) });
    open(targetOf(entry));
  };
  return { entries, fixes, recentRows, open, jump };
}

export function InboxActive({ activity }: { activity: ReturnType<typeof useInboxActivity> }) {
  const { entries, fixes, recentRows, open, jump } = activity;
  const pinned = useAttentionPinned();
  return (
    <>
      {fixes.length > 0 && (
        <section data-inbox-fixes className="border-t border-hairline/40 px-1.5 py-1.5">
          {fixes.map((item) => <NeedsYouLine key={`${item.kind}:${item.id}`} item={item} onOpened={closeInbox} />)}
        </section>
      )}
      {(entries.length > 0 || pinned) && (
        <section data-inbox-active aria-label={t("attention.title")} className="border-t border-hairline/40 px-1.5 py-1.5">
          <div className="flex items-center gap-1 px-2 py-0.5">
            <span className="min-w-0 flex-1 truncate text-[12px] font-medium text-ink-secondary">{t("attention.title")}</span>
            <button type="button" data-inbox-pin onClick={() => setAttentionPinned(!pinned)} aria-label={t(pinned ? "attention.unpin" : "attention.pin")} title={t(pinned ? "attention.unpin" : "attention.pin")}
              className="flex size-6 items-center justify-center rounded-md text-ink-secondary hover:bg-raised hover:text-ink focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-focus">
              {pinned ? <PinOff size={14} aria-hidden="true" /> : <Pin size={14} aria-hidden="true" />}
            </button>
          </div>
          <AttentionThreadRows inset entries={entries} onJump={jump} />
        </section>
      )}
      {recentRows.length > 0 && (
        <section data-inbox-recent aria-label={t("inbox.section.recent")} className="border-t border-hairline/40 px-1.5 py-1.5">
          <h3 className="px-2 py-0.5 text-[12px] font-medium text-ink-secondary">{t("inbox.section.recent")}</h3>
          {recentRows.map(({ target, name, title }) => (
            <button key={JSON.stringify([target.botId, target.threadId])} type="button" onClick={() => open(target)}
              className="flex w-full min-w-0 items-center gap-2.5 rounded-md px-2 py-1.5 text-start text-[13px] text-ink hover:bg-menu-hover">
              <Clock3 size={16} aria-hidden="true" className="shrink-0 text-ink-secondary" />
              <span className="min-w-0 flex-1"><span className="block truncate">{title}</span><span className="block truncate text-[11px] text-ink-secondary">{name}</span></span>
            </button>
          ))}
        </section>
      )}
    </>
  );
}
