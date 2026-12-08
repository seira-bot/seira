import { t } from "@/lib/i18n";
import { useEffect, useRef, useState } from "react";
import { MessageSquare, MessagesSquare, Presentation, Search, Users } from "lucide-react";
import { BotAvatar } from "./Avatar";
import { openWhiteboard } from "@/lib/whiteboard-open";
import { useThreadWhiteboards } from "@/state/whiteboard-boards";
import type { WhiteboardSummary } from "../../shared/whiteboard";
import { api, openBot, openBotThread, openRoomThread, useStore, visibleNotificationThread, type Bot, type Group } from "@/state/store";
import { rankByName } from "@/lib/palette-rank";
import { useShowThreads } from "@/lib/thread-preferences";
import { cn } from "@/lib/cn";
import type { SearchHit } from "@/lib/search-hit";
import { landOnSearchHit } from "@/lib/focus-message";
import { imeComposing } from "@/lib/send-key";
import { formatUpdatedAt, threadUpdatedLabel } from "./SidebarThreadRow";
import { paletteThreads, recentThreads, sharedTitles, threadsMatching, type PaletteThread } from "./palette-threads";

type PaletteEntry =
  | { kind: "bot"; bot: Bot }
  | { kind: "room"; group: Group }
  | { kind: "thread"; thread: PaletteThread }
  | { kind: "message"; hit: SearchHit }
  | { kind: "board"; board: WhiteboardSummary };

const OPEN_EVENT = "seira:open-command-palette";

export function openCommandPalette() {
  window.dispatchEvent(new Event(OPEN_EVENT));
}

export function CommandPalette({ onOpenChange }: { onOpenChange?: (open: boolean) => void }) {
  const { state, dispatch } = useStore();
  const showThreads = useShowThreads();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [messageHits, setMessageHits] = useState<SearchHit[]>([]);
  const [searching, setSearching] = useState(false);
  const [cursor, setCursor] = useState(0);
  const selectedRef = useRef<HTMLButtonElement>(null);
  const opener = useRef<Element | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k" && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        opener.current ??= document.activeElement;
        setOpen((o) => !o);
      }
    };
    const onOpen = () => {
      opener.current ??= document.activeElement;
      setOpen(true);
    };
    window.addEventListener("keydown", onKey);
    window.addEventListener(OPEN_EVENT, onOpen);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener(OPEN_EVENT, onOpen);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    setQuery("");
    setMessageHits([]);
    setCursor(0);
    return () => {
      const back = opener.current;
      opener.current = null;
      if (back instanceof HTMLElement && back.isConnected) back.focus();
    };
  }, [open]);

  useEffect(() => {
    onOpenChange?.(open);
  }, [onOpenChange, open]);

  const q = query.trim().toLowerCase();
  const chatThread = visibleNotificationThread(state);
  const chatBoards = useThreadWhiteboards(chatThread ?? undefined, open);

  useEffect(() => {
    if (!open || !q) {
      setMessageHits([]);
      setSearching(false);
      return;
    }
    setMessageHits([]);
    setSearching(true);
    let alive = true;
    const settle = (hits: SearchHit[]) => {
      if (!alive) return;
      setMessageHits(hits);
      setSearching(false);
    };
    const timer = setTimeout(() => {
      api(`/api/search?q=${encodeURIComponent(q)}&limit=12`)
        .then((result: { hits?: SearchHit[] }) => settle(result.hits ?? []))
        .catch(() => settle([]));
    }, 150);
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [open, q]);

  useEffect(() => setCursor(0), [q]);

  useEffect(() => {
    selectedRef.current?.scrollIntoView({ block: "nearest" });
  }, [cursor, messageHits]);

  if (!open) return null;

  const shownBots = state.bots.filter((b) => !b.hidden);
  const bots = rankByName(shownBots, q);
  const rooms = rankByName(state.groups, q);
  const allThreads = paletteThreads(shownBots, state.groups);
  const threads = q ? threadsMatching(allThreads, q) : recentThreads(allThreads, visibleNotificationThread(state));
  const datedTitles = sharedTitles(threads);
  const now = Date.now();
  const threadEntries = threads.map((thread): PaletteEntry => ({ kind: "thread", thread }));
  const boardEntries = chatBoards
    .filter((board) => !q || board.title.toLowerCase().includes(q) || t("palette.openWhiteboard").toLowerCase().includes(q))
    .map((board): PaletteEntry => ({ kind: "board", board }));
  const entries: PaletteEntry[] = [
    ...boardEntries,
    ...(q ? [] : threadEntries),
    ...bots.map((bot): PaletteEntry => ({ kind: "bot", bot })),
    ...rooms.map((group): PaletteEntry => ({ kind: "room", group })),
    ...(q ? threadEntries : []),
    ...(q ? messageHits.map((hit): PaletteEntry => ({ kind: "message", hit })) : []),
  ];
  const selected = entries.length ? Math.min(cursor, entries.length - 1) : 0;

  const activate = async (entry: PaletteEntry) => {
    if (entry.kind === "board") {
      if (chatThread) openWhiteboard(chatThread, { boardId: entry.board.id });
    } else if (entry.kind === "message") {
      const hit = entry.hit;
      try {
        await landOnSearchHit(hit, state, dispatch, showThreads);
      } catch (error) {
        dispatch({ type: "error", message: error instanceof Error ? error.message : String(error) });
      }
    } else if (entry.kind === "bot") {
      openBot(dispatch, entry.bot, showThreads);
    } else if (entry.kind === "thread") {
      const { owner, threadId } = entry.thread;
      if (owner.kind === "bot") openBotThread(dispatch, owner.bot, threadId, showThreads);
      else openRoomThread(dispatch, { groupId: owner.group.id, threadId }, state.groups);
    } else {
      dispatch({ type: "select", id: entry.group.id });
    }
    setOpen(false);
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (imeComposing(e.nativeEvent)) { e.stopPropagation(); return; }
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      setOpen(false);
    } else if (e.key === "ArrowDown") {
      e.preventDefault();
      setCursor(entries.length ? (selected + 1) % entries.length : 0);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setCursor(entries.length ? (selected - 1 + entries.length) % entries.length : 0);
    } else if (e.key === "Enter") {
      e.preventDefault();
      const entry = entries[selected];
      if (entry) void activate(entry);
    }
  };

  const boardCount = boardEntries.length;
  const botOffset = boardCount + (q ? 0 : threads.length);
  const roomOffset = botOffset + bots.length;
  const threadOffset = q ? roomOffset + rooms.length : boardCount;
  const messageOffset = roomOffset + rooms.length + (q ? threads.length : 0);

  const row = (key: string, index: number, onPick: () => void, children: React.ReactNode, twoLine = false) => (
    <button
      key={key}
      ref={index === selected ? selectedRef : undefined}
      onClick={onPick}
      // mousemove, not mouseenter: rows shifting under a resting pointer must not steal the keyboard selection.
      onMouseMove={() => setCursor(index)}
      className={cn(
        "flex min-h-10 w-full items-center gap-3 rounded-lg px-2.5 py-1.5 text-start",
        twoLine && "flex-col items-stretch gap-0.5",
        index === selected ? "bg-ink/[0.06]" : "hover:bg-ink/[0.04]",
      )}
    >
      {children}
    </button>
  );

  const sectionHead = (label: string) => (
    <div className="px-3 pb-1 pt-2 text-[12px] font-medium text-ink-tertiary first:pt-1.5">{label}</div>
  );

  const boardSection = boardCount > 0 && (
    <>
      {sectionHead(t("palette.whiteboards"))}
      {boardEntries.map((entry, i) => entry.kind === "board" && row(
        `board:${entry.board.id}`,
        i,
        () => void activate(entry),
        <>
          <Presentation size={16} strokeWidth={1.75} className="mx-1 shrink-0 text-ink-secondary" />
          <span className="shrink-0 text-[14px] text-ink">{t("palette.openWhiteboard")}</span>
          <span dir="auto" className="min-w-0 truncate text-[13px] text-ink-secondary">{entry.board.title}</span>
        </>,
      ))}
    </>
  );

  const threadSection = threads.length > 0 && (
    <>
      {sectionHead(t(q ? "palette.threads" : "palette.recentThreads"))}
      {threads.map((thread, i) =>
        row(
          `thread:${thread.threadId}`,
          threadOffset + i,
          () => void activate({ kind: "thread", thread }),
          <>
            <MessagesSquare size={16} strokeWidth={1.75} className="mx-1 shrink-0 text-ink-secondary" />
            <span dir="auto" className={cn("min-w-0 truncate text-[14px]", thread.archived ? "text-ink-tertiary" : "text-ink", thread.unread && "font-semibold")}>{thread.title}</span>
            <span className="min-w-0 shrink truncate text-[13px] text-ink-secondary">
              {thread.ownerName} · {datedTitles.has(thread.title) ? formatUpdatedAt(thread.at) : threadUpdatedLabel(thread.at, now)}
            </span>
            <span className="ms-auto flex shrink-0 items-center gap-2">
              {thread.archived && <span className="text-[12px] text-ink-tertiary">{t("task.archived")}</span>}
              {thread.waiting && <span className="text-[12px] font-medium text-warning">{t("task.waiting")}</span>}
              {thread.unread && <span className="size-1.5 rounded-full bg-accent" role="img" aria-label={t("task.unread")} />}
            </span>
          </>,
        ),
      )}
    </>
  );

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/50 p-6 pt-[14vh] [:root[data-skin=daylight]_&]:bg-black/[0.18]"
      onMouseDown={(e) => e.target === e.currentTarget && setOpen(false)}
      onKeyDown={onKeyDown}
    >
      <div
        role="dialog" data-look="dialog"
        aria-modal="true"
        aria-label={t("palette.label")}
        className="popover-surface flex max-h-[min(520px,70vh)] w-full max-w-[560px] flex-col overflow-hidden ui-modal shadow-2xl shadow-black/60 motion-safe:animate-pop-in"
      >
        <div className="flex h-[52px] shrink-0 items-center gap-3 border-b border-hairline/40 px-4">
          <Search size={18} strokeWidth={1.75} className="shrink-0 text-ink-tertiary" />
          <input
            autoFocus
            dir="auto"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            aria-label={t("commandPalette.searchLabel")}
            placeholder={t("commandPalette.searchPlaceholder")}
            className="h-full w-full bg-transparent text-[14px] text-ink placeholder:text-ink-tertiary focus:outline-none"
          />
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {entries.length === 0 && !searching && (
            <div className="px-3 py-6 text-center text-[13px] text-ink-secondary">
              {q ? t("sidebar.noMatch", { query }) : t("palette.empty")}
            </div>
          )}
          {boardSection}
          {!q && threadSection}
          {bots.length > 0 && sectionHead(t("palette.bots"))}
          {bots.map((bot, i) =>
            row(
              `bot:${bot.id}`,
              botOffset + i,
              () => void activate({ kind: "bot", bot }),
              <>
                <BotAvatar bot={bot} state="happy" size={24} animated={false} />
                <span className="truncate text-[14px] text-ink">{bot.name}</span>
                {bot.title && (
                  <span className="min-w-0 truncate text-[13px] text-ink-secondary">{bot.title}</span>
                )}
              </>,
            ),
          )}
          {rooms.length > 0 && sectionHead(t("palette.groups"))}
          {rooms.map((group, i) =>
            row(
              `room:${group.id}`,
              roomOffset + i,
              () => void activate({ kind: "room", group }),
              <>
                <Users size={16} strokeWidth={1.75} className="mx-1 shrink-0 text-ink-secondary" />
                <span className="truncate text-[14px] text-ink">{group.name}</span>
              </>,
            ),
          )}
          {q && threadSection}
          {q && messageHits.length > 0 && sectionHead(t("palette.messages"))}
          {q &&
            messageHits.map((hit, i) => {
              const before = hit.snippet.slice(0, hit.matchStart);
              const match = hit.snippet.slice(hit.matchStart, hit.matchStart + hit.matchLength);
              const after = hit.snippet.slice(hit.matchStart + hit.matchLength);
              return row(
                `msg:${hit.threadId}:${hit.messageId}`,
                messageOffset + i,
                () => void activate({ kind: "message", hit }),
                <>
                  <span className="flex items-center gap-2 truncate text-[13px] font-medium text-ink">
                    <MessageSquare size={13} className="shrink-0 text-ink-secondary" />
                    {hit.name}
                    {hit.task ? <span className="font-normal text-ink-secondary"> · {hit.task}</span> : null}
                  </span>
                  <span className="line-clamp-2 text-[13px] text-ink-secondary">
                    {before}<mark className="rounded-sm bg-accent/25 px-0.5 text-ink">{match}</mark>{after}
                  </span>
                </>,
                true,
              );
            })}
          {searching && (
            <div role="status" className="px-3 py-2 text-[13px] text-ink-secondary">
              {t("palette.searchingMessages")}
            </div>
          )}
        </div>
        <div data-palette-foot="" className="flex shrink-0 gap-4 border-t border-hairline/40 px-4 py-2.5 text-[12px] text-ink-tertiary max-md:hidden">
          {([["↑↓", "palette.hint.move"], ["↵", "palette.hint.open"], ["esc", "palette.hint.close"]] as const).map(([key, label]) => (
            <span key={key} className="flex items-center gap-1.5">
              <kbd className="inline-grid h-5 min-w-5 place-items-center rounded-[5px] px-1 font-sans text-[11px] shadow-[inset_0_0_0_1px_var(--color-hairline)]">{key}</kbd>
              {t(label)}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}
