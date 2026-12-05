import { useEffect, useRef, useState } from "react";
import { ChevronDown, ChevronLeft, ChevronRight, EyeOff, FolderOpen, Lock, Megaphone, PhoneMissed, Users } from "lucide-react";

import { cn } from "@/lib/cn";
import { activeLocale, t } from "@/lib/i18n";
import {
  chatTimeLabel,
  inboxEntries,
  messageParts,
  WHATSAPP_CHAT_FILTERS,
  type WhatsAppChatFilter,
  type WhatsAppChatHandler,
  type WhatsAppChatView,
  type WhatsAppMessageView,
} from "../../shared/whatsapp-chats";

const iconButton = "inline-flex size-8 shrink-0 items-center justify-center rounded-full text-ink-secondary transition-colors hover:bg-raised-hover hover:text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus";
const rowClass = "flex w-full items-center gap-3 rounded-xl px-2 py-2 text-start transition-colors hover:bg-raised/60 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus";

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
          <span className="truncate text-[14px] font-medium leading-5 text-ink">{chat.name}</span>
          {chat.private && <Lock size={12} role="img" aria-label={t("apps.whatsapp.chats.private")} className="shrink-0 text-ink-tertiary" />}
        </span>
        <span className="block truncate text-[12px] leading-4 text-ink-secondary">{chat.private ? t("apps.whatsapp.chats.privateRow") : chat.preview}</span>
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

function Folder({ name, chats, unread, waiting, open, onToggle, onOpen }: {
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
      <button type="button" data-whatsapp-folder={name} aria-expanded={open} onClick={onToggle} className={rowClass}>
        <span aria-hidden="true" className="flex size-9 shrink-0 items-center justify-center rounded-lg bg-raised text-ink-secondary">
          <FolderOpen size={16} />
        </span>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-[14px] font-medium leading-5 text-ink">{name}</span>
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

function Inbox({ chats, filter, onFilter, expanded, onToggle, onOpen }: {
  chats: readonly WhatsAppChatView[];
  filter: WhatsAppChatFilter;
  onFilter: (filter: WhatsAppChatFilter) => void;
  expanded: ReadonlySet<string>;
  onToggle: (name: string) => void;
  onOpen: (id: string) => void;
}) {
  const entries = inboxEntries(chats, filter);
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
      {entries.length === 0 ? (
        <p className="py-8 text-center text-[13px] leading-5 text-ink-secondary">{t(EMPTY_KEY[chats.length === 0 ? "all" : filter])}</p>
      ) : (
        <div data-whatsapp-chats="" className="flex min-h-0 flex-1 flex-col gap-1 overflow-y-auto">
          {entries.map((entry) =>
            entry.type === "chat" ? (
              <ChatRow key={entry.chat.id} chat={entry.chat} onOpen={onOpen} />
            ) : (
              <Folder
                key={`community:${entry.name}`}
                name={entry.name}
                chats={entry.chats}
                unread={entry.unread}
                waiting={entry.waiting}
                open={expanded.has(entry.name)}
                onToggle={() => onToggle(entry.name)}
                onOpen={onOpen}
              />
            ),
          )}
        </div>
      )}
    </div>
  );
}

function Message({ message, group }: { message: WhatsAppMessageView; group: boolean }) {
  const out = message.side === "out";
  const stub = message.body !== "text";
  const StubIcon = message.body === "missedCall" ? PhoneMissed : message.body === "viewOnce" ? EyeOff : null;
  const stubKey = message.body === "deleted" ? "apps.whatsapp.chats.deleted" : message.body === "viewOnce" ? "apps.whatsapp.chats.viewOnce" : "apps.whatsapp.chats.missedCall";
  return (
    <li className={cn("flex max-w-[85%] flex-col gap-0.5", out ? "self-end items-end" : "self-start items-start")}>
      {message.author && (out || group) && <span className="px-1 text-[11px] leading-4 text-ink-tertiary">{message.author}</span>}
      <span className={cn("rounded-2xl px-3 py-2 text-[13px] leading-5", out ? "bg-control text-ink" : "bg-raised text-ink", stub && "italic text-ink-secondary")}>
        {stub ? (
          <span className="inline-flex items-center gap-1.5">
            {StubIcon && <StubIcon size={14} aria-hidden="true" />}
            {t(stubKey)}
          </span>
        ) : (
          messageParts(message.text ?? "", message.mentions).map((part, index) =>
            part.mention ? (
              <strong key={index} className="font-semibold">{part.text}</strong>
            ) : (
              <span key={index}>{part.text}</span>
            ),
          )
        )}
      </span>
      <span className="px-1 text-[11px] leading-4 text-ink-tertiary tabular-nums">{clock(message.at)}</span>
    </li>
  );
}

/** `messages` is absent for a Keep private chat: Seira does not save its messages, so nothing asks for them. */
function ChatView({ chat, messages, onBack }: { chat: WhatsAppChatView; messages?: readonly WhatsAppMessageView[]; onBack: () => void }) {
  const backRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    backRef.current?.focus();
  }, []);
  return (
    <div data-whatsapp-chat-view={chat.id} className="flex min-h-0 flex-1 flex-col gap-3">
      <div className="flex items-center gap-2">
        <button ref={backRef} type="button" onClick={onBack} aria-label={t("apps.whatsapp.chats.back")} className={iconButton}>
          <ChevronLeft size={18} aria-hidden="true" className="rtl:rotate-180" />
        </button>
        <ChatIcon chat={chat} />
        <div className="min-w-0 flex-1">
          <h4 className="flex min-w-0 items-center gap-1.5 text-[14px] font-semibold leading-5 text-ink">
            <span className="truncate">{chat.name}</span>
            {chat.private && <Lock size={12} role="img" aria-label={t("apps.whatsapp.chats.private")} className="shrink-0 text-ink-tertiary" />}
          </h4>
          {chat.handledBy && (
            <p className="truncate text-[12px] leading-4 text-ink-secondary">{t("apps.whatsapp.chats.handledBy", { names: chat.handledBy.name })}</p>
          )}
        </div>
      </div>
      {messages === undefined ? (
        <p className="py-8 text-center text-[13px] leading-5 text-ink-secondary">{t("apps.whatsapp.chats.privateView")}</p>
      ) : messages.length === 0 ? (
        <p className="py-8 text-center text-[13px] leading-5 text-ink-secondary">{t("apps.whatsapp.chats.noMessages")}</p>
      ) : (
        <ul aria-label={t("apps.whatsapp.chats.messages")} className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto">
          {messages.map((message) => (
            <Message key={message.id} message={message} group={chat.kind !== "direct"} />
          ))}
        </ul>
      )}
    </div>
  );
}

/** The Chats tab of one number: the inbox with its chips, and one chat to read. Read only. */
export function WhatsAppChatsTab({ chats, messages }: { chats: readonly WhatsAppChatView[]; messages: (chatId: string) => readonly WhatsAppMessageView[] }) {
  const [filter, setFilter] = useState<WhatsAppChatFilter>("all");
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [openId, setOpenId] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  // The chat just left: focus returns to its row once the inbox is back on screen.
  const returnTo = useRef<string | null>(null);
  const chat = chats.find((item) => item.id === openId) ?? null;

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
          messages={chat.private ? undefined : messages(chat.id)}
          onBack={() => {
            returnTo.current = chat.id;
            setOpenId(null);
          }}
        />
      ) : (
        <Inbox
          chats={chats}
          filter={filter}
          onFilter={setFilter}
          expanded={expanded}
          onToggle={(name) =>
            setExpanded((current) => {
              const next = new Set(current);
              if (!next.delete(name)) next.add(name);
              return next;
            })
          }
          onOpen={setOpenId}
        />
      )}
    </div>
  );
}
