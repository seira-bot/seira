import { useState } from "react";
import { ChevronDown, ChevronRight, SquareArrowOutUpRight, X } from "lucide-react";
import { currentTaskBot, useStore } from "@/state/store";
import { useStoreSelector } from "@/state/store-select";
import { openThread } from "@/state/thread-navigation";
import { useShowThreads } from "@/lib/thread-preferences";
import { forkView } from "@/lib/fork-view";
import { t } from "@/lib/i18n";
import { localizedTaskTitle } from "@/lib/task-title";
import { OneRowComposer } from "@/lib/composer-dock";
import { ChatView } from "./ChatView";
import { GroupView } from "./GroupView";

const ICON_BUTTON = "rounded p-1 text-ink-secondary hover:bg-raised hover:text-ink";

export function ForkPanel() {
  const threadId = useStoreSelector((state) => state.forkPanel?.threadId);
  return threadId ? <OpenForkPanel key={threadId} /> : null;
}

function OpenForkPanel() {
  const { state, dispatch } = useStore();
  const showThreads = useShowThreads();
  const [showEarlier, setShowEarlier] = useState(false);
  const panel = state.forkPanel;
  if (!panel) return null;
  const bot = panel.kind === "bot" ? state.bots.find((candidate) => candidate.id === panel.ownerId) : undefined;
  const group = panel.kind === "group" ? state.groups.find((candidate) => candidate.id === panel.ownerId) : undefined;
  const botTask = bot?.tasks?.find((candidate) => candidate.threadId === panel.threadId);
  const groupTask = group?.tasks?.find((candidate) => candidate.threadId === panel.threadId);
  const task = botTask ?? groupTask;
  const origin = task?.origin;
  const sourceTitle = origin ? (bot?.tasks ?? group?.tasks ?? []).find((candidate) => candidate.threadId === origin.threadId)?.title : undefined;
  const view = forkView(panel.messages, panel.activeLeafId, origin?.messageId);
  const folded = !showEarlier && view.start !== null;
  const messages = folded ? view.after : panel.messages;
  const openedBot = bot && botTask ? { ...currentTaskBot(bot, panel.threadId), messages, activeLeafId: panel.activeLeafId, hasMore: false } : null;
  const openedGroup = group && groupTask ? { ...group, threadId: panel.threadId, messages, hasMore: false,
    working: groupTask.working ?? false, busyBotId: groupTask.busyBotId ?? null,
    turnStartedAt: null, pinnedCwd: groupTask.pinnedCwd, pinnedMessageId: groupTask.pinnedMessageId } : null;
  const ready = !panel.loading && !panel.loadFailed && (openedBot || openedGroup);

  return (
    <aside aria-label={t("chat.forkPanel")} className="relative flex h-full w-[400px] min-w-[360px] max-w-[48vw] flex-col border-l border-hairline bg-app">
      <div className="flex items-start gap-2 border-b border-hairline px-4 py-2">
        <div className="min-w-0 flex-1">
          <div className="truncate text-sm font-medium text-ink">{task ? localizedTaskTitle(task.title) : t("chat.forkPanel")}</div>
          {sourceTitle && <div className="truncate text-[12px] text-ink-secondary">{t("chat.fork.from", { title: localizedTaskTitle(sourceTitle) })}</div>}
        </div>
        {task && <button type="button" aria-label={t("chat.fork.openAsConversation")} title={t("chat.fork.openAsConversation")} className={ICON_BUTTON}
          onClick={() => {
            dispatch({ type: "closeForkPanel" });
            openThread(dispatch, { botId: panel.ownerId, threadId: panel.threadId }, state, showThreads);
          }}><SquareArrowOutUpRight size={16} /></button>}
        <button type="button" aria-label={t("chat.closeForkPanel")} title={t("chat.closeForkPanel")} className={ICON_BUTTON}
          onClick={() => dispatch({ type: "closeForkPanel" })}><X size={16} /></button>
      </div>
      {ready && view.start && (
        <div className="border-b border-hairline px-4 py-2 text-[13px]" data-fork-start="">
          {view.earlier > 0 && (
            <button type="button" aria-expanded={showEarlier} className="flex items-center gap-1 rounded px-1 py-0.5 text-[12px] text-ink-secondary hover:bg-raised hover:text-ink"
              onClick={() => setShowEarlier((shown) => !shown)}>
              {showEarlier ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
              {t(showEarlier ? "chat.fork.hideEarlier" : "chat.fork.earlier", { count: view.earlier })}
            </button>
          )}
          {folded && <>
            <blockquote className="mt-1 line-clamp-3 border-l-2 border-hairline pl-2 text-ink-secondary">{view.start.text}</blockquote>
            <div className="mt-2 flex items-center gap-2 text-[11px] font-medium uppercase tracking-wide text-ink-tertiary" role="separator">
              <span className="h-px flex-1 bg-hairline" />{t("chat.fork.startsHere")}<span className="h-px flex-1 bg-hairline" />
            </div>
          </>}
        </div>
      )}
      <div className="min-h-0 flex-1"><OneRowComposer.Provider value={true}>
        {panel.loading ? <p className="p-4 text-sm text-ink-secondary">{t("chat.loadingFork")}</p>
          : panel.loadFailed ? <div className="flex items-center gap-3 p-4 text-sm text-ink-secondary">
            <span>{t("chat.forkUnavailable")}</span>
            <button type="button" className="rounded px-2 py-1 text-ink hover:bg-raised"
              onClick={() => dispatch({ type: "openForkPanel", kind: panel.kind, ownerId: panel.ownerId, threadId: panel.threadId })}>
              {t("chat.retry")}
            </button>
          </div>
          : openedBot ? <ChatView key={panel.threadId} bot={openedBot} inForkPanel />
            : openedGroup ? <GroupView key={panel.threadId} group={openedGroup} inForkPanel />
              : <p className="p-4 text-sm text-ink-secondary">{t("chat.forkUnavailable")}</p>}
      </OneRowComposer.Provider></div>
    </aside>
  );
}
