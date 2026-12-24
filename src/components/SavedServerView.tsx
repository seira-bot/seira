import { useLayoutEffect, useRef, type MouseEvent, type ReactNode } from "react";
import { CloudOff, RefreshCw } from "lucide-react";
import type { SavedBotRow, SavedCopy, SavedMessage, SavedRoomRow, SavedRowStatus } from "@/lib/saved-copy";
import type { AppState } from "@/state/store";
import { cn } from "@/lib/cn";
import { formatDateTime, formatTime } from "@/lib/clock-time";
import { t } from "@/lib/i18n";
import { loadSidebarWidth } from "@/lib/sidebar-preferences";
import { useQueuedMessages } from "@/lib/saved-copy-page";
import { askServerNow, useServerAnswer } from "@/lib/server-answer";
import { waitedTooLong } from "@/lib/saved-queue";
import { PHONE_LAYOUT, useMediaQuery } from "@/lib/use-media-query";
import { useStartingWorkspace } from "@/lib/workspace-starting";
import { BotAvatar } from "./Avatar";
import { SIMPLE_USER_BUBBLE } from "./chat-bubble";
import { PersonMarkdown } from "./PersonMarkdown";
import { ChatMarkdown } from "./ChatMarkdown";
import { ChatNotice } from "./ChatErrorBanner";
import { WindowDragStrip } from "./DesktopCapabilities";
import { useWorkspaceName } from "./DesktopWorkspaceSwitcher";
import { SavedComposer } from "./SavedComposer";
import { QueueNews, WaitingLine, waitingNews } from "./SavedQueue";
import { RoomMark } from "./StackedSeiras";

const STATUS: Record<Exclude<SavedRowStatus, "idle">, { label: "glance.working" | "glance.needsYou" | "savedCopy.failed"; dot: string }> = {
  working: { label: "glance.working", dot: "bg-success" },
  waiting: { label: "glance.needsYou", dot: "bg-warning" },
  failed: { label: "savedCopy.failed", dot: "bg-danger" },
};

function Row({ row, open }: { row: SavedBotRow | SavedRoomRow; open: boolean }) {
  const status = row.status === "idle" ? null : STATUS[row.status];
  return (
    <li data-saved-row={row.id} aria-current={open ? "true" : undefined} title={t("savedCopy.whenConnected")}
      className={cn("flex h-11 items-center gap-2.5 rounded-lg px-2", open && "bg-raised")}>
      {row.kind === "bot" ? <BotAvatar bot={{ name: row.name, color: row.color, mascotBody: row.body }} size={28} /> : <span className="flex size-7 shrink-0 items-center justify-center"><RoomMark density="comfortable" /></span>}
      <span className="min-w-0 flex-1">
        <span dir="auto" className="block truncate text-[13px] font-medium leading-[18px] text-ink">{row.name}</span>
        {status && <span className="flex items-center gap-1.5 text-[12px] leading-4 text-ink-tertiary"><span aria-hidden="true" className={cn("size-1.5 shrink-0 rounded-full", status.dot)} />{t(status.label)}</span>}
      </span>
      {row.unread > 0 && <span role="img" aria-label={t("task.unread")} className="size-2 shrink-0 rounded-full bg-ink-tertiary" />}
    </li>
  );
}

function SavedList({ copy, account }: { copy: SavedCopy; account: ReactNode }) {
  return (
    <aside data-saved-sidebar aria-label={t("sidebar.section.bots")} style={{ width: loadSidebarWidth() ?? 320 }}
      className="flex h-full max-w-[40%] shrink-0 flex-col border-e-[0.5px] border-edge bg-panel pt-[52px] max-md:hidden">
      <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
        {copy.sections.map((section, index) => (
          <section key={section.name ?? `main-${index}`} className="mb-3">
            <h2 dir="auto" className="truncate px-2 pb-1 text-[12px] font-medium leading-4 text-ink-tertiary">{section.name ?? t(section.bots.length ? "sidebar.section.bots" : "sidebar.section.channels")}</h2>
            <ul>{[...section.bots, ...section.rooms].map((row) => <Row key={row.id} row={row} open={row.id === copy.chat?.ownerId} />)}</ul>
          </section>
        ))}
      </div>
      {account && <div className="mx-3 shrink-0 border-t-[0.5px] border-edge pb-2 pt-1.5">{account}</div>}
    </aside>
  );
}

function Line({ message, chatName }: { message: SavedMessage; chatName: string }) {
  if (message.mine) return (
    <li data-saved-message={message.id} className="flex flex-col items-end gap-1">
      {message.name && <span className="text-[13px] font-semibold text-ink-secondary">{message.name}</span>}
      <div dir="auto" className={cn("max-w-[85%] whitespace-pre-wrap text-ink [overflow-wrap:anywhere]", SIMPLE_USER_BUBBLE)}><PersonMarkdown text={message.text} /></div>
    </li>
  );
  return (
    <li data-saved-message={message.id} className="max-w-[44rem]">
      <div className="mb-0.5 flex items-baseline gap-2">
        <span dir="auto" className="truncate text-[13px] font-semibold text-ink-secondary">{message.name || chatName}</span>
        <time className="shrink-0 text-[12px] tabular-nums text-ink-tertiary">{formatTime(message.at)}</time>
      </div>
      <div className="text-[15px] leading-[22px] text-ink"><ChatMarkdown text={message.text} /></div>
    </li>
  );
}

/** Over the chat while the server does not answer. The chip is what a screen reader hears, once. */
function ServerDown({ server, savedAt, trying }: { server: string; savedAt: number; trying: boolean }) {
  return (
    <div data-server-down className="w-full px-4">
      <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-hairline/40 bg-panel px-3 py-2 text-[13px] leading-[18px] text-ink-secondary">
        <p dir="auto" className="min-w-0 flex-1 basis-56 [overflow-wrap:anywhere]">{t("savedCopy.down.title", { server, time: formatDateTime(savedAt) })}</p>
        <button type="button" aria-disabled={trying || undefined} onClick={askServerNow} className="ui-button shrink-0 aria-disabled:opacity-50">
          <RefreshCw size={14} aria-hidden="true" className={cn("shrink-0", trying && "animate-spin motion-reduce:animate-none")} />{t("liveConnection.retry")}
        </button>
      </div>
    </div>
  );
}

/** The server's saved copy, to read while the live data loads. It takes only the copy and never the store, so nothing
 * saved can reach a live list. What is typed here waits on this device (`SavedComposer`): nothing here sends. `account` is the app's own You and Settings. */
export function SavedServerView({ copy, notice, account }: { copy: SavedCopy; notice: AppState["notice"]; account?: ReactNode }) {
  const narrow = useMediaQuery(PHONE_LAYOUT);
  const log = useRef<HTMLDivElement>(null);
  const chat = copy.chat;
  const { down, trying } = useServerAnswer(), starting = useStartingWorkspace(), name = useWorkspaceName() ?? t("savedCopy.down.thisServer");
  const server = down && !starting ? name : null;
  const queued = useQueuedMessages(), stop = queued.findIndex((message) => message.state === "failed" || waitedTooLong(message));
  const waiting = queued.map((message, at) => ({ message, held: stop !== -1 && at >= stop })).filter(({ message }) => message.ownerId === chat?.ownerId && message.threadId === chat.threadId);
  useLayoutEffect(() => { if (log.current) log.current.scrollTop = log.current.scrollHeight; }, [chat, waiting.length]);
  const waits = (event: MouseEvent) => {
    if (!(event.target instanceof Element) || !event.target.closest("a, button") || event.target.closest("[data-saved-waiting]")) return;
    event.preventDefault();
    event.stopPropagation();
  };
  const row = copy.sections.flatMap((section) => [...section.bots, ...section.rooms]).find((entry) => entry.id === chat?.ownerId);
  return (
    <>
      <SavedList copy={copy} account={narrow ? null : account} />
      <main data-saved-copy className="relative flex h-full min-w-0 flex-1 flex-col bg-app">
        <WindowDragStrip />
        <header className="flex h-[52px] shrink-0 items-center gap-2 px-4">
          {row?.kind === "bot" && <BotAvatar bot={{ name: row.name, color: row.color, mascotBody: row.body }} size={24} />}
          <h1 dir="auto" className="min-w-0 truncate text-[13px] font-medium text-ink">{chat?.name}</h1>
          <span role="status" data-saved-syncing className="ui-chip shrink-0 border border-hairline text-ink-secondary">
            {server === null ? <RefreshCw size={14} aria-hidden="true" className="shrink-0" /> : <CloudOff size={14} aria-hidden="true" className="shrink-0" />}{t(server === null ? "savedCopy.syncing" : "savedCopy.offline")}
          </span>
          {server === null && <span data-saved-at className="min-w-0 truncate text-[12px] text-ink-tertiary">{t("savedCopy.savedAt", { time: formatDateTime(copy.savedAt) })}</span>}
        </header>
        {server !== null && <ServerDown server={server} savedAt={copy.savedAt} trying={trying} />}
        <ChatNotice notice={notice} />
        <div ref={log} tabIndex={0} aria-label={t("savedCopy.messages")} role="region" onClickCapture={waits} className="min-h-0 flex-1 overflow-y-auto px-4 pb-4">
          <ol className="mx-auto flex w-full max-w-[48rem] flex-col gap-5">{chat?.messages.map((message) => <Line key={message.id} message={message} chatName={chat.name} />)}{waiting.map(({ message, held }) => <WaitingLine key={message.id} message={message} held={held} down={server} />)}</ol>
        </div>
        <QueueNews lines={waitingNews(waiting, server)} />
        <SavedComposer key={`${chat?.ownerId}:${chat?.threadId}`} chat={chat} room={row?.kind === "room"} listed={row !== undefined} />
        {narrow && account && <div className="shrink-0 border-t-[0.5px] border-edge px-3 pb-2 pt-1.5">{account}</div>}
      </main>
    </>
  );
}
