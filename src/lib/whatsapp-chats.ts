import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { saveBlob } from "@/components/whiteboard/whiteboard-export";
import { pageHidden, pageShown } from "@/lib/cloud-power";
import { t } from "@/lib/i18n";
import { api, ApiError } from "@/state/api";
import {
  WHATSAPP_PAGE,
  WHATSAPP_PAGE_MAX,
  type WhatsAppChatFilter,
  type WhatsAppChatHandler,
  type WhatsAppChatPage,
  type WhatsAppChatRecord,
  type WhatsAppChatView,
  WHATSAPP_OLDER,
  type WhatsAppOlderResult,
  type WhatsAppFileKind,
  type WhatsAppHandTo,
  type WhatsAppMessagePage,
  type WhatsAppMessageRecord,
  type WhatsAppMessageView,
} from "../../shared/whatsapp-chats";

export const WHATSAPP_CHATS_POLL_MS = 2_000;
/** A read that takes long is asked for less often, so thousands of chats do not keep the server busy. */
const REST_PER_READ = 20;
const LONGEST_REST_MS = 15_000;
const TIMEOUT_MS = 15_000;
/** WhatsApp has to confirm that a message is unsent. */
const ACTION_TIMEOUT_MS = 60_000;
/** Seira may download a file from the phone before it answers. */
const OPEN_FILE_TIMEOUT_MS = 120_000;
/** Seira rewrites the file with the chats, and that takes long when it is large. */
const PRIVATE_TIMEOUT_MS = 120_000;
/** Longer than the server waits for the phone. */
const OLDER_TIMEOUT_MS = 45_000;

/** Why something in a chat did not happen. `cannot`: that bot or department can't answer the chat. */
export type WhatsAppActionProblem = "cannot" | "too_late" | "no_message" | "unsure" | "not_running" | "failed";

const PROBLEMS: ReadonlySet<unknown> = new Set<WhatsAppActionProblem>(["cannot", "too_late", "no_message", "unsure", "not_running"]);

/** Why a file of a chat did not open. `gone`: the phone no longer has it. */
export type WhatsAppFileProblem = "gone" | "not_connected" | "not_running" | "too_large" | "timeout" | "failed";

const FILE_PROBLEMS: ReadonlyMap<string, WhatsAppFileProblem> = new Map<string, WhatsAppFileProblem>([
  ["not_found", "gone"], ["no_media", "gone"],
  ["not_connected", "not_connected"], ["not_linked", "not_connected"],
  ["not_running", "not_running"], ["closed", "not_running"], ["shutting_down", "not_running"], ["child_exited", "not_running"], ["unavailable", "not_running"], ["removed", "not_running"],
  ["too_large", "too_large"], ["timeout", "timeout"], ["cleared", "failed"],
]);

/** What the server gives of a message after it was unsent. */
function unsentRecord({ id, side, bot, kind, at }: WhatsAppMessageRecord): WhatsAppMessageRecord {
  return { id, side, ...(bot === undefined ? {} : { bot }), kind, at, deleted: true };
}

function fileDownloadName(header: string | null): string {
  const encoded = /(?:^|;)\s*filename\*\s*=\s*UTF-8''([^;]*)/iu.exec(header ?? "")?.[1]?.trim().replace(/^"|"$/gu, "");
  if (encoded) {
    try {
      const base = decodeURIComponent(encoded).split(/[\\/]/u).pop()?.replace(/\p{Cc}/gu, "").trim();
      if (base) return base;
    } catch {
      // Fall back to the plain name.
    }
  }
  const quoted = /(?:^|;)\s*filename\s*=\s*"((?:\\.|[^"\\])*)"/iu.exec(header ?? "")?.[1];
  const plain = quoted?.replace(/\\(.)/gu, "$1") ?? /(?:^|;)\s*filename\s*=\s*([^;]*)/iu.exec(header ?? "")?.[1]?.trim();
  const base = plain?.split(/[\\/]/u).pop()?.replace(/\p{Cc}/gu, "").trim();
  return base || "file";
}

const timedOut = (error: unknown): boolean => error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError");

/** What the person can do in a chat. Each one ends with null when it is done. */
export interface WhatsAppChatActions {
  letBotsAnswer: (chatId: string) => Promise<WhatsAppActionProblem | null>;
  /** Gives a chat to another bot or department of the same number. */
  handTo: (chatId: string, handler: WhatsAppChatHandler) => Promise<WhatsAppActionProblem | null>;
  /** Unsends one bot message for everyone. */
  unsend: (chatId: string, messageId: string) => Promise<WhatsAppActionProblem | null>;
  /** Opens the file of a message, downloading it from the phone when it is not here yet. */
  openFile: (chatId: string, messageId: string) => Promise<WhatsAppFileProblem | null>;
}

/** The older messages that only the phone has. `none`: it has no more of them. `no_answer`: it is offline, or too slow. */
export interface WhatsAppOlder {
  state: "ready" | "loading" | "none" | "no_answer";
  load: () => void;
}

/** What of the chats is on the screen. */
export interface WhatsAppChatsPlace {
  numberId: string;
  filter: WhatsAppChatFilter;
  /** The open chat, or null for the list. */
  chatId: string | null;
}

export interface WhatsAppChatsControls {
  /** The chats of the place on the screen. Null until the list was read for the first time. */
  chats: readonly WhatsAppChatView[] | null;
  /** The list is still that of another chip. */
  loading: boolean;
  /** The last read failed. What was read before stays. */
  failed: boolean;
  moreChats: boolean;
  /** The open chat as it is now, also when the chip does not list it any more. Null until it was read. */
  opened: WhatsAppChatView | null;
  /** The open chat is not there any more. */
  gone: boolean;
  /** The messages of one chat, oldest first. Null until they were read. */
  messages: (chatId: string) => readonly WhatsAppMessageView[] | null;
  moreMessages: boolean;
  /** Says what is on the screen, so that and nothing else is read. Null: nothing of the chats. */
  look: (place: WhatsAppChatsPlace | null) => void;
  /** Asks for more of what is on the screen: chats, or earlier messages. */
  showMore: () => void;
  /** Present when all stored messages of the open chat are on the screen and the phone can be asked for older ones. */
  older?: WhatsAppOlder;
  /** Turns Keep private of a chat on or off. False when it could not be changed. */
  keepPrivate: (chatId: string, on: boolean) => Promise<boolean>;
  /** Without it a chat can only be read. */
  actions?: WhatsAppChatActions;
}

const FILE_KINDS: ReadonlySet<string> = new Set<WhatsAppFileKind>(["image", "video", "audio", "voice", "document", "sticker"]);

/** The names that the server does not know, or gives as an id. */
export interface WhatsAppNames {
  /** The bots of this server. */
  bots: readonly { id: string; name: string }[];
  /** The name of the number that is open. */
  number: string;
}

const botName = (id: string, { bots }: WhatsAppNames) => bots.find((bot) => bot.id === id)?.name ?? t("apps.whatsapp.numbers.holderGone");
const personName = (phoneEnd: string | undefined) => (phoneEnd === undefined ? t("apps.whatsapp.chats.unknownPerson") : t("apps.whatsapp.chats.phoneEnd", { digits: phoneEnd }));

/** A text names a person with `@` and digits. The digits are nothing that the person can read, so a name takes their place. */
function namedText(record: WhatsAppMessageRecord, names: WhatsAppNames): Pick<WhatsAppMessageView, "text" | "mentions"> {
  const text = record.text ?? "";
  const people = new Map((record.mentions ?? []).map(({ digits, own, phoneEnd }) => [digits, own ? names.number : phoneEnd === undefined ? t("apps.whatsapp.chats.unknownPerson") : `…${phoneEnd}`]));
  if (people.size === 0) return { text };
  const used = new Set<string>();
  const named = text.replace(/@(\d+)/gu, (written, digits: string) => {
    const name = people.get(digits);
    if (name === undefined) return written;
    used.add(name);
    return `@${name}`;
  });
  return { text: named, mentions: [...used] };
}

export function whatsappMessageView(record: WhatsAppMessageRecord, names: WhatsAppNames): WhatsAppMessageView {
  const { id, side, at, kind } = record;
  // WhatsApp does not always say who called in a group.
  const author = side === "out" ? (record.bot === undefined ? undefined : botName(record.bot, names)) : kind === "call" ? undefined : personName(record.phoneEnd);
  const base = { id, side, at, ...(author === undefined ? {} : { author }) };
  if (record.deleted) return { ...base, body: "deleted" };
  if (record.viewOnce) return { ...base, body: "viewOnce" };
  if (kind === "call") return { ...base, body: "missedCall" };
  const file = FILE_KINDS.has(kind) ? { kind: kind as WhatsAppFileKind, ...record.file } : undefined;
  if (record.text === undefined && file === undefined) return { ...base, body: "unreadable" };
  return { ...base, body: "text", ...(record.text === undefined ? {} : namedText(record, names)), ...(file === undefined ? {} : { file }) };
}

export const WHATSAPP_FILE_LABEL = {
  image: "apps.whatsapp.chats.file.image",
  video: "apps.whatsapp.chats.file.video",
  audio: "apps.whatsapp.chats.file.audio",
  voice: "apps.whatsapp.chats.file.voice",
  document: "apps.whatsapp.chats.file.document",
  sticker: "apps.whatsapp.chats.file.sticker",
} as const satisfies Record<WhatsAppFileKind, string>;

export const WHATSAPP_STUB_LABEL = {
  deleted: "apps.whatsapp.chats.deleted",
  viewOnce: "apps.whatsapp.chats.viewOnce",
  missedCall: "apps.whatsapp.chats.missedCall",
  unreadable: "apps.whatsapp.chats.unreadable",
} as const satisfies Record<Exclude<WhatsAppMessageView["body"], "text">, string>;

/** The last message as one line of the list. */
function previewOf(record: WhatsAppChatRecord, names: WhatsAppNames): string {
  if (!record.last) return t("apps.whatsapp.chats.noMessages");
  const message = whatsappMessageView(record.last, names);
  const line = message.body !== "text" ? t(WHATSAPP_STUB_LABEL[message.body]) : message.text || (message.file ? message.file.name ?? t(WHATSAPP_FILE_LABEL[message.file.kind]) : "");
  return message.side === "in" && record.kind === "group" && message.author ? `${message.author}: ${line}` : line;
}

export function whatsappChatView(record: WhatsAppChatRecord, numberId: string, names: WhatsAppNames): WhatsAppChatView {
  const { id, kind, title, phoneEnd, at, unread, waiting, community, quietUntil, bot } = record;
  const name = kind === "direct" ? personName(phoneEnd) : title ?? t(kind === "group" ? "apps.whatsapp.chats.unnamedGroup" : "apps.whatsapp.chats.unnamedChannel");
  const base = { id, numberId, kind, name, at, unread, waiting, ...(community === undefined ? {} : { community }) };
  if (record.private) return { ...base, private: true };
  return {
    ...base,
    private: false,
    preview: previewOf(record, names),
    ...(bot === undefined ? {} : { handledBy: { id: bot, name: botName(bot, names), kind: "bot" as const } }),
    ...(quietUntil === undefined ? {} : { quietUntil }),
  };
}

type ReadList = { numberId: string; filter: WhatsAppChatFilter; page: WhatsAppChatPage };
type ReadChat = { numberId: string; id: string; page: WhatsAppMessagePage | null };

/** The chats of one number as the server has them. While they are on the screen it reads them again and again, so a new message shows. */
export function useWhatsAppChats(bots: WhatsAppNames["bots"], numbers: readonly { id: string; name: string }[] | null): WhatsAppChatsControls {
  const [place, setPlace] = useState<WhatsAppChatsPlace | null>(null);
  const [list, setList] = useState<ReadList | null>(null);
  /** `page` is null when the server says that there is no such chat. */
  const [chat, setChat] = useState<ReadChat | null>(null);
  const [failed, setFailed] = useState(false);
  const [limit, setLimit] = useState({ chats: WHATSAPP_PAGE, messages: WHATSAPP_PAGE });
  const [version, setVersion] = useState(0);
  const [older, setOlder] = useState<WhatsAppOlder["state"] | "loaded">("ready");
  /** The request of the chat on the screen. The answer to an earlier one changes nothing. */
  const asking = useRef<object | null>(null);
  const current = useRef<WhatsAppChatsPlace | null>(null);

  const look = useCallback((next: WhatsAppChatsPlace | null) => {
    const before = current.current;
    current.current = next;
    if (before?.numberId !== next?.numberId || before?.chatId !== next?.chatId) {
      asking.current = null;
      setOlder("ready");
    }
    setLimit((now) => ({
      chats: before?.numberId === next?.numberId && before?.filter === next?.filter ? now.chats : WHATSAPP_PAGE,
      messages: before?.chatId === next?.chatId ? now.messages : WHATSAPP_PAGE,
    }));
    setFailed(false);
    setChat((now) => (now?.page ? now : null));
    setPlace(next);
  }, []);

  const numberId = place?.numberId, filter = place?.filter, chatId = place?.chatId ?? null;
  const wanted = chatId === null ? limit.chats : limit.messages;
  useEffect(() => {
    if (numberId === undefined || filter === undefined) return undefined;
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const base = `/api/whatsapp/numbers/${numberId}/chats`;
    const read = async (background: boolean): Promise<void> => {
      const init = { background, signal: stop.signal, timeoutMs: TIMEOUT_MS };
      if (chatId === null) {
        const page = await api<WhatsAppChatPage>(`${base}?filter=${filter}&limit=${wanted}`, init);
        if (!stop.signal.aborted) setList({ numberId, filter, page });
        return;
      }
      const page = await api<WhatsAppMessagePage>(`${base}/${chatId}/messages?limit=${wanted}`, init);
      if (stop.signal.aborted) return;
      setChat({ numberId, id: chatId, page });
      setOlder((now) => (now === "loaded" ? "ready" : now));
      // The next read says it when nobody can see the page now.
      if (page.chat.unread === 0 || pageHidden()) return;
      // The list shows no count for the chat that the person just read, also before it is read again.
      setList((now) => now && { ...now, page: { ...now.page, chats: now.page.chats.map((one) => (one.id === chatId ? { ...one, unread: 0 } : one)) } });
      // When this fails, the next read tries it again.
      void api(`${base}/${chatId}/seen`, { method: "POST", body: JSON.stringify({ seen: page.seen }), timeoutMs: TIMEOUT_MS }).catch(() => {});
    };
    const follow = async (background: boolean) => {
      let asked = Date.now();
      try {
        if (background) await pageShown(stop.signal);
        asked = Date.now();
        await read(background);
        if (!stop.signal.aborted) setFailed(false);
      } catch (error) {
        if (stop.signal.aborted) return;
        if (chatId !== null && error instanceof ApiError && error.body?.code === "no_chat") return setChat({ numberId, id: chatId, page: null });
        setFailed(true);
      }
      if (!stop.signal.aborted) timer = setTimeout(() => void follow(true), Math.max(WHATSAPP_CHATS_POLL_MS, Math.min((Date.now() - asked) * REST_PER_READ, LONGEST_REST_MS)));
    };
    void follow(false);
    return () => {
      stop.abort();
      clearTimeout(timer);
    };
  }, [numberId, filter, chatId, wanted, version]);

  const keepPrivate = useCallback(async (id: string, on: boolean) => {
    const number = current.current?.numberId;
    if (number === undefined) return false;
    try {
      await api(`/api/whatsapp/numbers/${number}/chats/${id}/private`, { method: "POST", body: JSON.stringify({ on }), timeoutMs: PRIVATE_TIMEOUT_MS });
    } catch {
      return false;
    }
    // Nothing of the chat stays on the screen until the next read.
    if (on) {
      const hidden = (record: WhatsAppChatRecord): WhatsAppChatRecord => {
        if (record.id !== id) return record;
        const { last: _last, bot: _bot, quietUntil: _quietUntil, ...rest } = record;
        return { ...rest, unread: 0, waiting: false, private: true };
      };
      setList((now) => now && { ...now, page: { ...now.page, chats: now.page.chats.map(hidden) } });
      setChat((now) => (now?.page && now.id === id ? { ...now, page: { ...now.page, chat: hidden(now.page.chat), messages: [], more: false } } : now));
    }
    setVersion((now) => now + 1);
    return true;
  }, []);

  const actions = useMemo<WhatsAppChatActions>(() => {
    const act = async (id: string, path: string, body: object, change: (page: WhatsAppMessagePage) => WhatsAppMessagePage = (page) => page): Promise<WhatsAppActionProblem | null> => {
      const number = current.current?.numberId;
      if (number === undefined) return "failed";
      let problem: WhatsAppActionProblem | null = null;
      try {
        await api(`/api/whatsapp/numbers/${number}/chats/${id}/${path}`, { method: "POST", body: JSON.stringify(body), timeoutMs: ACTION_TIMEOUT_MS });
        // The screen shows it at once, and the next read confirms it.
        setChat((now) => (now?.page && now.numberId === number && now.id === id ? { ...now, page: change(now.page) } : now));
      } catch (error) {
        const code = error instanceof ApiError ? error.body?.code : undefined;
        problem = PROBLEMS.has(code) ? (code as WhatsAppActionProblem) : "failed";
      }
      setVersion((now) => now + 1);
      return problem;
    };
    const openFile = async (id: string, message: string): Promise<WhatsAppFileProblem | null> => {
      const number = current.current?.numberId;
      if (number === undefined) return "failed";
      let response: Response;
      try {
        response = await fetch(`/api/whatsapp/numbers/${number}/chats/${id}/messages/${message}/file`, { cache: "no-store", signal: AbortSignal.timeout(OPEN_FILE_TIMEOUT_MS) });
      } catch (error) {
        return timedOut(error) ? "timeout" : "failed";
      }
      if (!response.ok) {
        let code: unknown;
        try {
          code = (await response.json() as { code?: unknown })?.code;
        } catch {
          code = undefined;
        }
        return (typeof code === "string" ? FILE_PROBLEMS.get(code) : undefined) ?? "failed";
      }
      try {
        saveBlob(await response.blob(), fileDownloadName(response.headers.get("content-disposition")));
      } catch (error) {
        return timedOut(error) ? "timeout" : "failed";
      }
      return null;
    };
    return {
      letBotsAnswer: (id) => act(id, "answer-now", {}, (page) => ({ ...page, chat: { ...page.chat, quietUntil: undefined } })),
      handTo: (id, handler) => act(id, "hand-to", { kind: handler.kind, id: handler.id } satisfies WhatsAppHandTo, (page) => (handler.kind === "bot" ? { ...page, chat: { ...page.chat, bot: handler.id } } : page)),
      unsend: (id, message) => act(id, `messages/${message}/unsend`, {}, (page) => ({ ...page, messages: page.messages.map((one) => (one.id === message ? unsentRecord(one) : one)) })),
      openFile,
    };
  }, []);

  const showMore = useCallback(() => {
    const part = current.current?.chatId == null ? "chats" : "messages";
    setLimit((now) => ({ ...now, [part]: Math.min(now[part] * 2, WHATSAPP_PAGE_MAX) }));
  }, []);

  const loadOlder = useCallback(async () => {
    const at = current.current;
    if (at?.chatId == null || asking.current) return;
    const mine = (asking.current = {});
    setOlder("loading");
    let result: WhatsAppOlderResult = "no_answer";
    try {
      ({ result } = await api<{ result: WhatsAppOlderResult }>(`/api/whatsapp/numbers/${at.numberId}/chats/${at.chatId}/older`, { method: "POST", body: "{}", timeoutMs: OLDER_TIMEOUT_MS }));
    } catch {
      // The person can try again.
    }
    if (asking.current !== mine) return;
    asking.current = null;
    setOlder(result);
    // The next read shows them.
    if (result === "loaded") setLimit((now) => ({ ...now, messages: Math.min(now.messages + WHATSAPP_OLDER, WHATSAPP_PAGE_MAX) }));
  }, []);

  const names = useMemo<WhatsAppNames>(() => ({ bots, number: numbers?.find(({ id }) => id === numberId)?.name ?? "" }), [bots, numbers, numberId]);
  const listed = list?.numberId === numberId ? list : null;
  const read = chat && chat.numberId === numberId && chat.id === chatId ? chat : null;
  const chats = useMemo(() => listed && listed.page.chats.map((record) => whatsappChatView(record, listed.numberId, names)), [listed, names]);
  const opened = useMemo(() => (read?.page ? whatsappChatView(read.page.chat, read.numberId, names) : null), [read, names]);
  const shown = useMemo(() => read?.page?.messages.map((record) => whatsappMessageView(record, names)) ?? null, [read, names]);
  const messages = useCallback((id: string) => (id === chatId ? shown : null), [chatId, shown]);

  return {
    chats,
    loading: listed !== null && listed.filter !== filter,
    failed,
    moreChats: listed !== null && listed.filter === filter && listed.page.more && limit.chats < WHATSAPP_PAGE_MAX,
    opened,
    gone: read !== null && read.page === null,
    messages,
    moreMessages: read?.page?.more === true && limit.messages < WHATSAPP_PAGE_MAX,
    look,
    showMore,
    ...(read?.page?.older && !read.page.more && (older === "loaded" || limit.messages < WHATSAPP_PAGE_MAX) ? { older: { state: older === "loaded" ? "loading" as const : older, load: () => void loadOlder() } } : {}),
    keepPrivate,
    actions,
  };
}

export interface WhatsAppChatChoices {
  /** Null until the list was read. */
  chats: readonly WhatsAppChatView[] | null;
  more: boolean;
  failed: boolean;
  /** The `round` that the list is from. */
  round: number;
  showMore: () => void;
}

/** The chats of one number to choose from. Read once for each `round`: a list that moves is hard to choose from. */
export function useWhatsAppChatChoices(numberId: string, { bots, number }: WhatsAppNames, round = 0): WhatsAppChatChoices {
  const [page, setPage] = useState<(WhatsAppChatPage & { round: number }) | null>(null);
  const [failed, setFailed] = useState(false);
  const [limit, setLimit] = useState(WHATSAPP_PAGE);
  useEffect(() => {
    const stop = new AbortController();
    setFailed(false);
    api<WhatsAppChatPage>(`/api/whatsapp/numbers/${numberId}/chats?filter=all&limit=${limit}`, { signal: stop.signal, timeoutMs: TIMEOUT_MS }).then(
      (answer) => { if (!stop.signal.aborted) setPage({ ...answer, round }); },
      () => { if (!stop.signal.aborted) setFailed(true); },
    );
    return () => stop.abort();
  }, [numberId, limit, round]);
  const chats = useMemo(() => page && page.chats.map((record) => whatsappChatView(record, numberId, { bots, number })), [page, numberId, bots, number]);
  const showMore = useCallback(() => setLimit((now) => Math.min(now * 2, WHATSAPP_PAGE_MAX)), []);
  return { chats, more: page?.more === true && limit < WHATSAPP_PAGE_MAX, failed, round: page?.round ?? 0, showMore };
}
