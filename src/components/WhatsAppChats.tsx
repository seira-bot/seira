import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, EyeOff, FolderOpen, Loader2, Lock, Megaphone, Paperclip, PhoneMissed, Users } from "lucide-react";

import { cn } from "@/lib/cn";
import { activeLocale, t } from "@/lib/i18n";
import { useAdvancedMode } from "@/lib/interface-mode";
import { WHATSAPP_FILE_LABEL, WHATSAPP_STUB_LABEL, type WhatsAppActionProblem, type WhatsAppChatActions, type WhatsAppChatsControls, type WhatsAppFileProblem, type WhatsAppOlder } from "@/lib/whatsapp-chats";
import { bringInView } from "./WhatsAppParts";
import {
  canUnsend,
  chatTimeLabel,
  inboxEntries,
  messageParts,
  quietLeft,
  WHATSAPP_CHAT_FILTERS,
  type WhatsAppChatFilter,
  type WhatsAppChatHandler,
  type WhatsAppChatView,
  type WhatsAppMessageView,
} from "../../shared/whatsapp-chats";

const iconButton = "inline-flex size-8 shrink-0 items-center justify-center rounded-full text-ink-secondary transition-colors hover:bg-raised-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus";
const rowClass = "flex w-full items-center gap-3 rounded-xl px-2 py-2 text-start transition-colors hover:bg-raised/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus";

const moreButton = "inline-flex h-8 shrink-0 items-center self-center rounded-full bg-control/80 px-3 text-[13px] font-medium leading-5 text-ink transition-colors hover:bg-raised-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus";

const FILTER_LABEL = {
  all: "apps.whatsapp.chats.filter.all",
  waiting: "apps.whatsapp.chats.filter.waiting",
  groups: "apps.whatsapp.chats.filter.groups",
  channels: "apps.whatsapp.chats.filter.channels",
} as const satisfies Record<WhatsAppChatFilter, string>;

const EMPTY_KEY = {
  all: "apps.whatsapp.chats.empty",
  waiting: "apps.whatsapp.chats.emptyWaiting",
  groups: "apps.whatsapp.chats.emptyGroups",
  channels: "apps.whatsapp.chats.emptyChannels",
} as const satisfies Record<WhatsAppChatFilter, string>;

const clock = (epochMs: number) => new Date(epochMs).toLocaleTimeString(activeLocale(), { hour: "2-digit", minute: "2-digit" });
const day = (epochMs: number) => new Date(epochMs).toLocaleDateString(activeLocale(), { month: "short", day: "numeric" });
const when = (at: number) => chatTimeLabel(at, Date.now(), clock, day);

function initial(name: string): string {
  return [...name.trim()][0]?.toUpperCase() ?? "";
}

function ChatIcon({ chat }: { chat: WhatsAppChatView }) {
  const Icon = chat.kind === "group" ? Users : chat.kind === "channel" ? Megaphone : null;
  return (
    <span aria-hidden="true" className={cn("flex size-9 shrink-0 items-center justify-center bg-raised text-[14px] font-semibold text-ink-secondary", chat.kind === "direct" ? "rounded-full" : "rounded-lg")}>
      {Icon ? <Icon size={16} /> : initial(chat.name)}
    </span>
  );
}

function Waiting() {
  return (
    <p role="status" className="inline-flex items-center justify-center gap-2 py-8 text-[13px] leading-5 text-ink-secondary">
      <Loader2 size={14} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
      {t("apps.whatsapp.link.waiting")}
    </p>
  );
}

/** One small avatar of the bot or department that holds the chat, with its name as the label. */
function HandledBy({ handler }: { handler: WhatsAppChatHandler | undefined }) {
  if (!handler) return null;
  const label = t("apps.whatsapp.chats.handledBy", { names: handler.name });
  return (
    <span role="img" aria-label={label} title={label} className="flex shrink-0 items-center">
      <span aria-hidden="true" className={cn("flex size-5 items-center justify-center border border-panel bg-control text-[10px] font-semibold text-ink-secondary", handler.kind === "department" ? "rounded-md" : "rounded-full")}>
        {initial(handler.name)}
      </span>
    </span>
  );
}

function Unread({ count }: { count: number }) {
  if (count === 0) return null;
  return (
    <span className="inline-flex min-w-5 items-center justify-center rounded-full bg-ink px-1.5 text-[11px] font-semibold leading-5 text-app tabular-nums">
      <span aria-hidden="true">{count}</span>
      <span className="sr-only">{t("apps.whatsapp.chats.unread", { count })}</span>
    </span>
  );
}

function ChatRow({ chat, nested = false, onOpen }: { chat: WhatsAppChatView; nested?: boolean; onOpen: (id: string) => void }) {
  return (
    <button type="button" data-whatsapp-chat={chat.id} onClick={() => onOpen(chat.id)} className={cn(rowClass, nested && "ps-6")}>
      <ChatIcon chat={chat} />
      <span className="min-w-0 flex-1">
        <span className="flex min-w-0 items-center gap-1.5">
          <span dir="auto" className="truncate text-[14px] font-medium leading-5 text-ink">{chat.name}</span>
          {chat.private && <Lock size={12} role="img" aria-label={t("apps.whatsapp.chats.private")} className="shrink-0 text-ink-tertiary" />}
        </span>
        <span dir="auto" className="block truncate text-[12px] leading-4 text-ink-secondary">{chat.private ? t("apps.whatsapp.chats.privateRow") : chat.preview}</span>
      </span>
      <span className="flex shrink-0 flex-col items-end gap-1">
        <span className="text-[11px] leading-4 text-ink-tertiary tabular-nums">{when(chat.at)}</span>
        <span className="flex items-center gap-1.5">
          <HandledBy handler={chat.handledBy} />
          <Unread count={chat.unread} />
        </span>
      </span>
      <ChevronRight size={16} aria-hidden="true" className="shrink-0 text-ink-tertiary rtl:rotate-180" />
    </button>
  );
}

function Folder({ id, name, chats, unread, waiting, open, onToggle, onOpen }: {
  id: string;
  name: string;
  chats: readonly WhatsAppChatView[];
  unread: number;
  waiting: boolean;
  open: boolean;
  onToggle: () => void;
  onOpen: (id: string) => void;
}) {
  return (
    <>
      <button type="button" data-whatsapp-folder={id} aria-expanded={open} onClick={onToggle} className={rowClass}>
        <span aria-hidden="true" className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-raised text-ink-secondary">
          <FolderOpen size={16} />
        </span>
        <span className="min-w-0 flex-1">
          <span dir="auto" className="block truncate text-[14px] font-medium leading-5 text-ink">{name}</span>
          <span className="block truncate text-[12px] leading-4 text-ink-secondary">
            {t("apps.whatsapp.chats.communityCount", { count: chats.length })}
            {waiting ? ` · ${t("apps.whatsapp.chats.filter.waiting")}` : ""}
          </span>
        </span>
        <Unread count={unread} />
        <ChevronDown size={16} aria-hidden="true" className={cn("shrink-0 text-ink-tertiary transition-transform", !open && "-rotate-90 rtl:rotate-90")} />
      </button>
      {open && chats.map((chat) => <ChatRow key={chat.id} chat={chat} nested onOpen={onOpen} />)}
    </>
  );
}

function Inbox({ chats, loading, more, onMore, filter, onFilter, expanded, onToggle, onOpen }: {
  /** Null until the list was read. */
  chats: readonly WhatsAppChatView[] | null;
  /** The list of this chip is on its way. */
  loading: boolean;
  more: boolean;
  onMore: () => void;
  filter: WhatsAppChatFilter;
  onFilter: (filter: WhatsAppChatFilter) => void;
  expanded: ReadonlySet<string>;
  onToggle: (id: string) => void;
  onOpen: (id: string) => void;
}) {
  const entries = inboxEntries(chats ?? [], filter);
  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      <div role="group" aria-label={t("apps.whatsapp.chats.filters")} className="flex flex-wrap gap-2">
        {WHATSAPP_CHAT_FILTERS.map((item) => (
          <button
            key={item}
            type="button"
            aria-pressed={filter === item}
            onClick={() => onFilter(item)}
            className={cn(
              "inline-flex h-8 items-center rounded-full px-3 text-[13px] font-medium leading-5 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus",
              filter === item ? "bg-ink text-app" : "bg-control/80 text-ink hover:bg-raised-hover",
            )}
          >
            {t(FILTER_LABEL[item])}
          </button>
        ))}
      </div>
      {entries.length === 0 && (loading || chats === null) ? (
        <Waiting />
      ) : entries.length === 0 ? (
        <p className="py-8 text-center text-[13px] leading-5 text-ink-secondary">{t(EMPTY_KEY[filter])}</p>
      ) : (
        <div data-whatsapp-chats="" className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto">
          {entries.map((entry) =>
            entry.type === "chat" ? (
              <ChatRow key={entry.chat.id} chat={entry.chat} onOpen={onOpen} />
            ) : (
              <Folder
                key={`community:${entry.id}`}
                id={entry.id}
                name={entry.name}
                chats={entry.chats}
                unread={entry.unread}
                waiting={entry.waiting}
                open={expanded.has(entry.id)}
                onToggle={() => onToggle(entry.id)}
                onOpen={onOpen}
              />
            ),
          )}
          {more && <button type="button" onClick={onMore} className={cn(moreButton, "my-2")}>{t("apps.whatsapp.chats.more")}</button>}
        </div>
      )}
    </div>
  );
}

const UNSEND_PROBLEM = {
  too_late: "apps.whatsapp.chats.unsendTooLate",
  no_message: "apps.whatsapp.chats.unsendGone",
  unsure: "apps.whatsapp.chats.unsendUnsure",
  not_running: "apps.whatsapp.chats.notRunning",
  cannot: "apps.whatsapp.chats.unsendFailed",
  failed: "apps.whatsapp.chats.unsendFailed",
} as const satisfies Record<WhatsAppActionProblem, string>;

const FILE_PROBLEM = {
  gone: "apps.whatsapp.chats.fileGone",
  not_connected: "apps.whatsapp.chats.fileNotConnected",
  not_running: "apps.whatsapp.chats.notRunning",
  too_large: "apps.whatsapp.chats.fileTooLarge",
  timeout: "apps.whatsapp.chats.fileTimeout",
  failed: "apps.whatsapp.chats.fileFailed",
} as const satisfies Record<WhatsAppFileProblem, string>;

function Message({ message, group, now, onUnsend, onOpenFile }: {
  message: WhatsAppMessageView;
  group: boolean;
  now: number;
  onUnsend?: (id: string) => Promise<WhatsAppActionProblem | null>;
  onOpenFile?: (id: string) => Promise<WhatsAppFileProblem | null>;
}) {
  const [asking, setAsking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<WhatsAppActionProblem | null>(null);
  const [fileBusy, setFileBusy] = useState(false);
  const [fileProblem, setFileProblem] = useState<WhatsAppFileProblem | null>(null);
  const itemRef = useRef<HTMLLIElement>(null);
  const unsendRef = useRef<HTMLButtonElement>(null);
  const out = message.side === "out";
  const stub = message.body === "text" ? null : WHATSAPP_STUB_LABEL[message.body];
  const StubIcon = message.body === "missedCall" ? PhoneMissed : message.body === "viewOnce" ? EyeOff : null;
  const unsendable = onUnsend !== undefined && canUnsend(message, now);
  const openFile = async () => {
    if (!onOpenFile || fileBusy) return;
    setFileBusy(true);
    setFileProblem(null);
    const wrong = await onOpenFile(message.id);
    setFileBusy(false);
    setFileProblem(wrong);
  };
  return (
    <li ref={itemRef} tabIndex={-1} className={cn("flex max-w-[85%] flex-col gap-0.5 focus:outline-none", out ? "self-end items-end" : "self-start items-start")}>
      {message.author && (out || group) && <span dir="auto" className="max-w-full truncate px-1 text-[11px] leading-4 text-ink-tertiary">{message.author}</span>}
      <span className={cn("max-w-full whitespace-pre-wrap rounded-2xl px-3 py-2 text-[13px] leading-5 [overflow-wrap:anywhere]", out ? "bg-control text-ink" : "bg-raised text-ink", stub && "italic text-ink-secondary")}>
        {stub ? (
          <span className="inline-flex items-center gap-1.5">
            {StubIcon && <StubIcon size={14} aria-hidden="true" />}
            {t(stub)}
          </span>
        ) : (
          <>
            {message.file && (
              <span className="flex items-center gap-1.5 text-ink-secondary">
                <Paperclip size={14} aria-hidden="true" className="shrink-0" />
                {onOpenFile ? (
                  <button
                    type="button"
                    data-whatsapp-file={message.id}
                    aria-disabled={fileBusy}
                    onClick={() => { if (!fileBusy) void openFile(); }}
                    className="inline-flex min-w-0 flex-wrap items-center gap-x-1.5 rounded text-start underline-offset-2 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus aria-disabled:opacity-70"
                  >
                    <span className="min-w-0">
                      {t(WHATSAPP_FILE_LABEL[message.file.kind])}{message.file.name && <> · <bdi>{message.file.name}</bdi></>}
                    </span>
                    <span className="inline-flex shrink-0 items-center gap-1 text-[11px] font-medium">
                      {fileBusy && <Loader2 size={12} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />}
                      {t(fileBusy ? "apps.whatsapp.chats.downloading" : "apps.whatsapp.chats.openFile")}
                    </span>
                  </button>
                ) : (
                  <span>{t(WHATSAPP_FILE_LABEL[message.file.kind])}{message.file.name && <> · <bdi>{message.file.name}</bdi></>}</span>
                )}
              </span>
            )}
            {message.text && (
              <span dir="auto" className="block">
                {messageParts(message.text, message.mentions).map((part, index) =>
                  part.mention ? (
                    <strong key={index} className="font-semibold">{part.text}</strong>
                  ) : (
                    <span key={index}>{part.text}</span>
                  ),
                )}
              </span>
            )}
          </>
        )}
      </span>
      <span className="flex items-center gap-2 px-1 text-[11px] leading-4 text-ink-tertiary">
        <span className="tabular-nums">{clock(message.at)}</span>
        {busy && (
          <span role="status" className="inline-flex items-center gap-1">
            <Loader2 size={12} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />
            {t("apps.whatsapp.chats.unsending")}
          </span>
        )}
        {unsendable && !asking && !busy && (
          <button
            ref={unsendRef}
            type="button"
            aria-label={t("apps.whatsapp.chats.unsendAt", { time: clock(message.at) })}
            onClick={() => {
              setProblem(null);
              setAsking(true);
            }}
            className="rounded text-ink-secondary underline-offset-2 hover:text-ink hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
          >
            {t("apps.whatsapp.chats.unsend")}
          </button>
        )}
      </span>
      {unsendable && asking && (
        <span
          data-escape-first=""
          role="group"
          aria-label={t("apps.whatsapp.chats.unsendAsk")}
          className="flex flex-wrap items-center justify-end gap-2 px-1 text-[12px] leading-5 text-ink"
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.stopPropagation();
            setAsking(false);
          }}
        >
          <span>{t("apps.whatsapp.chats.unsendAsk")}</span>
          <button
            type="button"
            autoFocus
            onClick={async () => {
              setAsking(false);
              setBusy(true);
              itemRef.current?.focus();
              setProblem(await onUnsend(message.id));
              setBusy(false);
            }}
            className="rounded-full bg-ink px-2.5 py-0.5 text-[12px] font-medium text-app focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus"
          >
            {t("apps.whatsapp.chats.unsend")}
          </button>
          <button type="button" onClick={() => setAsking(false)} className="rounded-full bg-control/80 px-2.5 py-0.5 text-[12px] font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus">
            {t("common.cancel")}
          </button>
        </span>
      )}
      {problem && <span role="alert" className="px-1 text-[12px] leading-5 text-danger">{t(UNSEND_PROBLEM[problem])}</span>}
      {fileProblem && <span ref={bringInView} role="alert" data-whatsapp-file-problem={fileProblem} className="px-1 text-[12px] leading-5 text-danger">{t(FILE_PROBLEM[fileProblem])}</span>}
    </li>
  );
}

/**
 * Shown while bots stay quiet in a chat because the person wrote in it from the phone. Without the two actions it only says so.
 * Let bots answer now ends the quiet period. Hand to... gives the chat to another bot or department.
 */
function QuietBanner({ chat, handlers, onLetAnswer, onHandTo }: {
  chat: WhatsAppChatView;
  handlers: readonly WhatsAppChatHandler[];
  onLetAnswer?: () => Promise<WhatsAppActionProblem | null>;
  onHandTo?: (handler: WhatsAppChatHandler) => Promise<WhatsAppActionProblem | null>;
}) {
  const [picking, setPicking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  /** One at a time: a second click could give the chat away twice. */
  const run = async (act: () => Promise<WhatsAppActionProblem | null>, failure: (problem: WhatsAppActionProblem) => string) => {
    if (busy) return;
    setBusy(true);
    setProblem(null);
    const wrong = await act();
    setBusy(false);
    if (wrong) setProblem(wrong === "not_running" ? t("apps.whatsapp.chats.notRunning") : failure(wrong));
  };
  const handRef = useRef<HTMLButtonElement>(null);
  const others = onHandTo === undefined ? [] : handlers.filter((handler) => handler.id !== chat.handledBy?.id);
  const action = "inline-flex h-8 items-center rounded-full bg-control/80 px-3 text-[13px] font-medium leading-5 text-ink transition-colors hover:bg-raised-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus aria-disabled:opacity-50";
  return (
    <section data-whatsapp-quiet="" aria-label={t("apps.whatsapp.chats.quietLabel")} className="flex flex-col gap-2 rounded-xl bg-raised px-3 py-2">
      <p className="text-[13px] leading-5 text-ink">{t("apps.whatsapp.chats.quiet", { time: clock(chat.quietUntil ?? 0) })}</p>
      {(onLetAnswer || others.length > 0) && <div className="flex flex-wrap items-center gap-2">
        {onLetAnswer && <button type="button" aria-disabled={busy} onClick={() => void run(onLetAnswer, () => t("apps.whatsapp.chats.letFailed"))} className={action}>{t("apps.whatsapp.chats.letBotsAnswer")}</button>}
        {others.length > 0 && (
          <button ref={handRef} type="button" aria-expanded={picking} aria-disabled={busy} onClick={() => !busy && setPicking((open) => !open)} className={action}>
            {t("apps.whatsapp.chats.handTo")}
          </button>
        )}
      </div>}
      {picking && others.length > 0 && (
        <div
          data-escape-first=""
          role="group"
          aria-label={t("apps.whatsapp.chats.handToLabel")}
          className="flex flex-wrap gap-2"
          onKeyDown={(event) => {
            if (event.key !== "Escape") return;
            event.stopPropagation();
            setPicking(false);
            handRef.current?.focus();
          }}
        >
          {others.map((handler, index) => (
            <button
              key={handler.id}
              type="button"
              autoFocus={index === 0}
              onClick={() => {
                if (onHandTo) void run(() => onHandTo(handler), (wrong) => t(wrong === "cannot" ? "apps.whatsapp.chats.handCannot" : "apps.whatsapp.chats.handFailed", { name: handler.name }));
                setPicking(false);
                handRef.current?.focus();
              }}
              className={action}
            >
              {handler.name}
            </button>
          ))}
        </div>
      )}
      {problem && <p role="alert" className="text-[13px] leading-5 text-danger">{problem}</p>}
    </section>
  );
}

/** How far from the end the person can be and still follow new messages. */
const NEAR_END_PX = 48;
const isAtEnd = (list: HTMLElement) => list.scrollHeight - list.scrollTop - list.clientHeight < NEAR_END_PX;

/** The top of a chat of which every stored message is on the screen: only the phone has older ones. */
function OlderRow({ older, onLoad }: { older: WhatsAppOlder; onLoad: () => void }) {
  const loading = older.state === "loading";
  return (
    <li data-whatsapp-older={older.state} className="flex flex-col items-center gap-1 py-1 text-center">
      <span role="status" className={cn("text-[12px] leading-5 text-ink-secondary", older.state === "none" && "py-1.5")}>
        {older.state === "none" ? t("apps.whatsapp.chats.olderNone") : older.state === "no_answer" ? t("apps.whatsapp.chats.olderNoAnswer") : loading && <span className="sr-only">{t("apps.whatsapp.chats.olderLoading")}</span>}
      </span>
      {older.state !== "none" && (
        <button type="button" aria-disabled={loading} onClick={() => { if (!loading) onLoad(); }} className={cn(moreButton, "gap-2", loading && "cursor-default hover:bg-control/80")}>
          {loading && <Loader2 size={14} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />}
          {t(loading ? "apps.whatsapp.chats.olderLoading" : older.state === "no_answer" ? "common.tryAgain" : "apps.whatsapp.chats.older")}
        </button>
      )}
    </li>
  );
}

/** The messages with the newest one in view. A person who scrolled up stays at the same message when others come. */
function MessageList({ messages, group, now, more, onMore, older, onUnsend, onOpenFile }: {
  messages: readonly WhatsAppMessageView[];
  group: boolean;
  now: number;
  more: boolean;
  onMore: () => void;
  older?: WhatsAppOlder;
  onUnsend?: (id: string) => Promise<WhatsAppActionProblem | null>;
  onOpenFile?: (id: string) => Promise<WhatsAppFileProblem | null>;
}) {
  const listRef = useRef<HTMLUListElement>(null);
  const atEnd = useRef(true);
  /** The person asked for older messages, and these must not move what they read. */
  const asked = useRef(false);
  const before = useRef<{ first: string | undefined; height: number }>({ first: undefined, height: 0 });
  const first = messages[0]?.id;
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!list) return;
    const height = list.scrollHeight;
    const added = first !== before.current.first && messages.some(({ id }) => id === before.current.first);
    if (added && (asked.current || !atEnd.current)) {
      list.scrollTop += height - before.current.height;
      asked.current = false;
      atEnd.current = isAtEnd(list);
    } else if (atEnd.current) list.scrollTop = height;
    before.current = { first, height };
  }, [messages, first]);
  const olderState = older?.state;
  const olderBefore = useRef(olderState);
  useLayoutEffect(() => {
    // The row at the top can be higher now, and that is no older message.
    if (listRef.current) before.current.height = listRef.current.scrollHeight;
    // The button that had the focus is gone.
    if (olderBefore.current === "loading" && (olderState === undefined || olderState === "none") && document.activeElement === document.body) listRef.current?.focus({ preventScroll: true });
    olderBefore.current = olderState;
  }, [olderState]);
  return (
    <ul
      ref={listRef}
      tabIndex={0}
      aria-label={t("apps.whatsapp.chats.messages")}
      onScroll={({ currentTarget: list }) => {
        atEnd.current = isAtEnd(list);
      }}
      className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto rounded-lg [overflow-anchor:none] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus"
    >
      {more && (
        <li className="flex justify-center py-1">
          <button
            type="button"
            onClick={() => {
              asked.current = true;
              onMore();
            }}
            className={moreButton}
          >
            {t("apps.whatsapp.chats.earlier")}
          </button>
        </li>
      )}
      {!more && older && (
        <OlderRow
          older={older}
          onLoad={() => {
            asked.current = true;
            older.load();
          }}
        />
      )}
      {messages.map((message) => (
        <Message key={message.id} message={message} group={group} now={now} onUnsend={onUnsend} onOpenFile={onOpenFile} />
      ))}
    </ul>
  );
}

/** Asks before Keep private changes: turning it on deletes what Seira saved of the chat. */
function PrivateAsk({ on, onConfirm, onCancel }: { on: boolean; onConfirm: () => Promise<boolean>; onCancel: () => void }) {
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  return (
    <section
      data-escape-first=""
      data-whatsapp-private-ask=""
      aria-labelledby="whatsapp-private-ask"
      className="flex flex-col gap-2 rounded-xl bg-raised px-3 py-2"
      onKeyDown={(event) => {
        if (event.key !== "Escape") return;
        event.stopPropagation();
        onCancel();
      }}
    >
      <p id="whatsapp-private-ask" className="text-[13px] leading-5 text-ink">{t(on ? "apps.whatsapp.chats.privateOnAsk" : "apps.whatsapp.chats.privateOffAsk")}</p>
      {failed && <p role="alert" className="text-[13px] leading-5 text-danger">{t("apps.whatsapp.chats.privateFailed")}</p>}
      <div className="flex flex-wrap items-center gap-2">
        <button
          type="button"
          disabled={busy}
          onClick={async () => {
            setBusy(true);
            setFailed(false);
            const changed = await onConfirm();
            if (!mounted.current) return;
            setBusy(false);
            setFailed(!changed);
          }}
          className="inline-flex h-8 items-center gap-2 rounded-full bg-ink px-3 text-[13px] font-medium leading-5 text-app transition-opacity hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus disabled:opacity-50"
        >
          {busy && <Loader2 size={14} aria-hidden="true" className="animate-spin motion-reduce:animate-none" />}
          {t(on ? "apps.whatsapp.numbers.private" : "apps.whatsapp.chats.privateOff")}
        </button>
        <button type="button" autoFocus onClick={onCancel} className={cn(moreButton, "self-auto")}>{t("common.cancel")}</button>
      </div>
    </section>
  );
}

/** `messages` is absent for a Keep private chat: Seira does not save its messages, so nothing asks for them. Null: they are on their way. */
function ChatView({ chat, messages, more, onMore, older, handlers, actions, onKeepPrivate, onBack }: {
  chat: WhatsAppChatView;
  messages?: readonly WhatsAppMessageView[] | null;
  more: boolean;
  onMore: () => void;
  older?: WhatsAppOlder;
  handlers: readonly WhatsAppChatHandler[];
  actions?: WhatsAppChatActions;
  onKeepPrivate: (on: boolean) => Promise<boolean>;
  onBack: () => void;
}) {
  const backRef = useRef<HTMLButtonElement>(null);
  const privateRef = useRef<HTMLButtonElement>(null);
  const [asking, setAsking] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    backRef.current?.focus();
  }, []);
  // The banner goes away by itself when the quiet period ends.
  useEffect(() => {
    const left = quietLeft(chat, Date.now());
    if (left === 0) return undefined;
    const timer = setTimeout(() => setNow(Date.now()), left + 50);
    return () => clearTimeout(timer);
  }, [chat]);
  const quiet = quietLeft(chat, now) > 0;
  return (
    <div data-whatsapp-chat-view={chat.id} className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex items-center gap-2">
        <button ref={backRef} type="button" onClick={onBack} aria-label={t("apps.whatsapp.chats.back")} className={iconButton}>
          <ChevronLeft size={18} aria-hidden="true" className="rtl:rotate-180" />
        </button>
        <ChatIcon chat={chat} />
        <div className="min-w-0 flex-1">
          <h4 className="flex min-w-0 items-center gap-1.5 text-[14px] font-semibold leading-5 text-ink">
            <span dir="auto" className="truncate">{chat.name}</span>
            {chat.private && <Lock size={12} role="img" aria-label={t("apps.whatsapp.chats.private")} className="shrink-0 text-ink-tertiary" />}
          </h4>
          {chat.handledBy && (
            <p className="truncate text-[12px] leading-4 text-ink-secondary">{t("apps.whatsapp.chats.handledBy", { names: chat.handledBy.name })}</p>
          )}
        </div>
        <button ref={privateRef} type="button" aria-expanded={asking} onClick={() => setAsking((open) => !open)} className={cn(moreButton, "self-auto")}>
          {t(chat.private ? "apps.whatsapp.chats.privateOff" : "apps.whatsapp.numbers.private")}
        </button>
      </div>
      {asking && (
        <PrivateAsk
          on={!chat.private}
          onConfirm={async () => {
            const changed = await onKeepPrivate(!chat.private);
            if (changed) {
              setAsking(false);
              privateRef.current?.focus();
            }
            return changed;
          }}
          onCancel={() => {
            setAsking(false);
            privateRef.current?.focus();
          }}
        />
      )}
      {quiet && (
        <QuietBanner
          key={chat.id}
          chat={chat}
          handlers={handlers}
          onLetAnswer={actions && (async () => {
            const problem = await actions.letBotsAnswer(chat.id);
            // The banner goes away, and focus must not go with it.
            if (problem === null) backRef.current?.focus();
            return problem;
          })}
          onHandTo={actions && ((handler) => actions.handTo(chat.id, handler))}
        />
      )}
      {messages === undefined ? (
        <p className="py-8 text-center text-[13px] leading-5 text-ink-secondary">{t("apps.whatsapp.chats.privateView")}</p>
      ) : messages === null ? (
        <Waiting />
      ) : messages.length === 0 ? (
        <p className="py-8 text-center text-[13px] leading-5 text-ink-secondary">{t("apps.whatsapp.chats.noMessages")}</p>
      ) : (
        <MessageList messages={messages} group={chat.kind === "group"} now={now} more={more} onMore={onMore} older={older} onUnsend={actions && ((id) => actions.unsend(chat.id, id))} onOpenFile={actions && ((id) => actions.openFile(chat.id, id))} />
      )}
    </div>
  );
}

/** The Chats tab of one number: the inbox with its chips, and one chat to read, with the takeover banner and Unsend. */
export function WhatsAppChatsTab({ numberId, controls, handlers }: {
  numberId: string;
  controls: WhatsAppChatsControls;
  /** The bots and departments that answer this number: the ones a chat can be handed to. */
  handlers: readonly WhatsAppChatHandler[];
}) {
  const { look, opened, gone, showMore, actions } = controls;
  const advanced = useAdvancedMode();
  const chats = controls.chats?.filter((item) => item.numberId === numberId) ?? null;
  const [filter, setFilter] = useState<WhatsAppChatFilter>("all");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [openId, setOpenId] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  // The chat just left: focus returns to its row once the inbox is back on screen.
  const returnTo = useRef<string | null>(null);
  /** The open chat as the list had it. Shown until the chat itself is read. */
  const [picked, setPicked] = useState<WhatsAppChatView | null>(null);
  const chat = openId === null ? null : opened?.id === openId ? opened : chats?.find((item) => item.id === openId) ?? picked;

  useEffect(() => look({ numberId, filter, chatId: openId }), [look, numberId, filter, openId]);
  useEffect(() => () => look(null), [look]);
  // Seira does not have the chat any more, so there is nothing to read.
  useEffect(() => {
    if (gone) setOpenId(null);
  }, [gone]);

  useEffect(() => {
    if (openId !== null || returnTo.current === null) return;
    const id = returnTo.current;
    returnTo.current = null;
    rootRef.current?.querySelector<HTMLElement>(`[data-whatsapp-chat="${CSS.escape(id)}"]`)?.focus();
  }, [openId]);

  return (
    <div ref={rootRef} className="flex min-h-0 flex-1 flex-col">
      {chat ? (
        <ChatView
          key={chat.id}
          chat={chat}
          messages={chat.private ? undefined : controls.messages(chat.id)}
          more={controls.moreMessages}
          onMore={showMore}
          older={advanced ? controls.older : undefined}
          handlers={handlers}
          actions={actions}
          onKeepPrivate={(on) => controls.keepPrivate(chat.id, on)}
          onBack={() => {
            returnTo.current = chat.id;
            setOpenId(null);
          }}
        />
      ) : (
        <Inbox
          chats={chats}
          loading={controls.loading}
          more={controls.moreChats}
          onMore={showMore}
          filter={filter}
          onFilter={setFilter}
          expanded={expanded}
          onToggle={(id) =>
            setExpanded((current) => {
              const next = new Set(current);
              if (!next.delete(id)) next.add(id);
              return next;
            })
          }
          onOpen={(id) => {
            setPicked(chats?.find((item) => item.id === id) ?? null);
            setOpenId(id);
          }}
        />
      )}
      {controls.failed && <p role="alert" className="py-2 text-[13px] leading-5 text-danger">{t("apps.whatsapp.chats.failed")}</p>}
    </div>
  );
}
