import type { WaMessageKind } from "./whatsapp-wire.ts";

/** What kind of conversation a chat is. */
export type WhatsAppChatKind = "direct" | "group" | "channel";

/** The chips above the chat list. */
export type WhatsAppChatFilter = "all" | "waiting" | "groups" | "channels";

export const WHATSAPP_CHAT_FILTERS: readonly WhatsAppChatFilter[] = ["all", "waiting", "groups", "channels"];

/** A bot or a department that handles one chat. */
export interface WhatsAppChatHandler {
  id: string;
  name: string;
  kind: "bot" | "department";
}

/** The bot or the department that the person gives a chat to. */
export type WhatsAppHandTo = Pick<WhatsAppChatHandler, "id" | "kind">;

/** A community has a name that people outside give it, so two of them can have the same one. */
export interface WhatsAppCommunity {
  id: string;
  name: string;
}

interface WhatsAppChatBase {
  id: string;
  numberId: string;
  kind: WhatsAppChatKind;
  name: string;
  /** When the last message came, in epoch milliseconds. */
  at: number;
  unread: number;
  /** The chat waits for the person: no bot may answer it. */
  waiting: boolean;
  /** The one bot or department that holds the chat. A chat has one holder, so two bots never answer the same chat. */
  handledBy?: WhatsAppChatHandler;
  /** The community this group belongs to. Groups of one community show in one folder. */
  community?: WhatsAppCommunity;
  /** The person wrote in this chat from the phone: bots stay quiet until this time, in epoch milliseconds. */
  quietUntil?: number;
}

/**
 * One chat as the inbox shows it.
 * A Keep private chat carries no content: Seira does not save its messages and no bot opens it,
 * so the type has no `preview` and no holder for it.
 */
export type WhatsAppChatView =
  | (WhatsAppChatBase & {
      private: false;
      /** The last message, as one line. */
      preview: string;
    })
  | (WhatsAppChatBase & {
      private: true;
      preview?: undefined;
      handledBy?: undefined;
      quietUntil?: undefined;
    });

/** `unreadable`: there is a message, and Seira does not know what is in it. */
export type WhatsAppMessageBody = "text" | "deleted" | "viewOnce" | "missedCall" | "unreadable";

export type WhatsAppFileKind = "image" | "video" | "audio" | "voice" | "document" | "sticker";

/** One message in a chat. */
export interface WhatsAppMessageView {
  id: string;
  /** `in` came from the other side, `out` went from the number. */
  side: "in" | "out";
  /** In a group, the sender. For an `out` message, the bot that sent it. */
  author?: string;
  body: WhatsAppMessageBody;
  text?: string;
  /** The file that came with the message. The text is its caption then. */
  file?: { kind: WhatsAppFileKind; name?: string };
  /** Names that the text mentions, written as `@Name` in the text. */
  mentions?: readonly string[];
  at: number;
}

/**
 * One message as the server gives it. A person has no name here: the server knows the end of the phone number at most.
 * The bot is an id, because a bot can get another name.
 */
export interface WhatsAppMessageRecord {
  id: string;
  side: "in" | "out";
  /** For an `out` message: the bot that sent it. Missing when the person did. */
  bot?: string;
  /** For an `in` message: the last digits of the phone number of the sender. */
  phoneEnd?: string;
  kind: WaMessageKind;
  deleted?: true;
  /** WhatsApp gives only the kind of a view-once message. */
  viewOnce?: true;
  text?: string;
  file?: { name?: string };
  /** Who the text names with `@` and digits. `own`: the number itself. */
  mentions?: readonly { digits: string; phoneEnd?: string; own?: true }[];
  at: number;
}

/** One chat as the server gives it. A chat in Keep private has no message, no bot and no count. */
export interface WhatsAppChatRecord {
  id: string;
  kind: WhatsAppChatKind;
  /** The name of a group or a channel, when WhatsApp told it. */
  title?: string;
  /** For a direct chat: the last digits of the phone number. */
  phoneEnd?: string;
  at: number;
  unread: number;
  waiting: boolean;
  private: boolean;
  /** The bot that has the chat now. */
  bot?: string;
  community?: WhatsAppCommunity;
  quietUntil?: number;
  last?: WhatsAppMessageRecord;
}

/** The chats that come first in the list. A community counts as one, and all of its groups are here. */
export interface WhatsAppChatPage {
  chats: readonly WhatsAppChatRecord[];
  more: boolean;
}

/** The newest messages of one chat, oldest first. */
export interface WhatsAppMessagePage {
  chat: WhatsAppChatRecord;
  messages: readonly WhatsAppMessageRecord[];
  more: boolean;
  /** The phone can be asked for messages that are older than all of the stored ones. */
  older?: true;
  /** Send this back to say that the person opened the chat and saw what is in it now. */
  seen: number;
}

/** How many older messages the phone is asked for at a time. */
export const WHATSAPP_OLDER = 50;

/** `none`: the phone answered, and there is nothing older to show. `no_answer`: it is offline, or too slow. */
export type WhatsAppOlderResult = "loaded" | "none" | "no_answer";

/** How many chats or messages one request gives when it does not say, and the most that it can ask for. */
export const WHATSAPP_PAGE = 50;
export const WHATSAPP_PAGE_MAX = 3_200;

/** What the list needs to know to put a chat in its place. */
type Listed = Pick<WhatsAppChatBase, "kind" | "at" | "unread" | "waiting" | "community">;

export type WhatsAppInboxEntry<T extends Listed = WhatsAppChatView> =
  | { type: "chat"; chat: T }
  | { type: "community"; id: string; name: string; chats: readonly T[]; unread: number; waiting: boolean };

export function chatMatches(chat: Pick<Listed, "kind" | "waiting">, filter: WhatsAppChatFilter): boolean {
  switch (filter) {
    case "all":
      return true;
    case "waiting":
      return chat.waiting;
    case "groups":
      return chat.kind === "group";
    case "channels":
      return chat.kind === "channel";
  }
}

/**
 * The rows of the inbox: newest first, with the groups of one community folded into one folder.
 * A folder sits where its newest chat would sit. A folder with no matching chat is left out.
 */
export function inboxEntries<T extends Listed>(chats: readonly T[], filter: WhatsAppChatFilter): WhatsAppInboxEntry<T>[] {
  const shown = chats.filter((chat) => chatMatches(chat, filter)).sort((a, b) => b.at - a.at);
  const entries: WhatsAppInboxEntry<T>[] = [];
  const folders = new Map<string, T[]>();
  for (const chat of shown) {
    if (chat.kind !== "group" || !chat.community) {
      entries.push({ type: "chat", chat });
      continue;
    }
    const folder = folders.get(chat.community.id);
    if (folder) {
      folder.push(chat);
      continue;
    }
    const next = [chat];
    folders.set(chat.community.id, next);
    entries.push({ type: "community", ...chat.community, chats: next, unread: 0, waiting: false });
  }
  return entries.map((entry) =>
    entry.type === "community"
      ? { ...entry, unread: entry.chats.reduce((sum, chat) => sum + chat.unread, 0), waiting: entry.chats.some((chat) => chat.waiting) }
      : entry,
  );
}

/** Today's chats show the time, older chats show the date. Both come from the caller, so locale stays out of here. */
export function chatTimeLabel(at: number, now: number, formatClock: (epochMs: number) => string, formatDate: (epochMs: number) => string): string {
  return new Date(at).toDateString() === new Date(now).toDateString() ? formatClock(at) : formatDate(at);
}

/** Splits a message into plain parts and the `@Name` parts that mention someone, in order. */
export function messageParts(text: string, mentions: readonly string[] = []): Array<{ text: string; mention: boolean }> {
  const tokens = mentions.map((name) => `@${name}`).filter((token) => token.length > 1).sort((a, b) => b.length - a.length);
  if (tokens.length === 0) return [{ text, mention: false }];
  const parts: Array<{ text: string; mention: boolean }> = [];
  let rest = text;
  while (rest !== "") {
    let hit = -1;
    let token = "";
    for (const candidate of tokens) {
      const index = rest.indexOf(candidate);
      if (index !== -1 && (hit === -1 || index < hit)) {
        hit = index;
        token = candidate;
      }
    }
    if (hit === -1) {
      parts.push({ text: rest, mention: false });
      break;
    }
    if (hit > 0) parts.push({ text: rest.slice(0, hit), mention: false });
    parts.push({ text: token, mention: true });
    rest = rest.slice(hit + token.length);
  }
  return parts;
}

/** Minutes that bots stay quiet in a chat after the person writes in it from the phone. */
export const WHATSAPP_QUIET_MINUTES = 30;

/** WhatsApp lets a message be unsent for everyone for about two days. */
export const WHATSAPP_UNSEND_WINDOW_MS = 2 * 24 * 60 * 60 * 1000;

/** Milliseconds of quiet that are left in a chat, or 0 when bots may answer. */
export function quietLeft(chat: WhatsAppChatView, now: number): number {
  return chat.private || chat.quietUntil === undefined ? 0 : Math.max(0, chat.quietUntil - now);
}

/** Ends the quiet period of one chat at once. */
export function withoutQuiet(chats: readonly WhatsAppChatView[], chatId: string): WhatsAppChatView[] {
  return chats.map((chat) => (chat.id === chatId && !chat.private ? { ...chat, quietUntil: undefined } : chat));
}

/** Gives one chat to another bot or department. A chat always has one holder. A Keep private chat has none. */
export function handedTo(chats: readonly WhatsAppChatView[], chatId: string, handler: WhatsAppChatHandler): WhatsAppChatView[] {
  return chats.map((chat) => (chat.id === chatId && !chat.private ? { ...chat, handledBy: handler } : chat));
}

/** A bot message can be unsent while WhatsApp still allows it. */
export function canUnsend(message: WhatsAppMessageView, now: number): boolean {
  return message.side === "out" && message.author !== undefined && message.body === "text" && now - message.at < WHATSAPP_UNSEND_WINDOW_MS;
}

/** What is left of a message after it is unsent for everyone. */
export function unsentMessage(message: WhatsAppMessageView): WhatsAppMessageView {
  return { id: message.id, side: message.side, ...(message.author ? { author: message.author } : {}), body: "deleted", at: message.at };
}
