import {
  inboxEntries,
  type WhatsAppChatFilter,
  type WhatsAppChatPage,
  type WhatsAppChatRecord,
  type WhatsAppMessagePage,
  type WhatsAppMessageRecord,
} from "../../shared/whatsapp-chats.ts";
import { type Departments, isPrivate, roleIn } from "./access.ts";
import { chatId } from "./agent-tools.ts";
import { isSetApart } from "./chat-address.ts";
import type { ChatStore, MessageKey } from "./chat-store.ts";
import { cleanWhatsAppFileName } from "./file-name.ts";
import type { InboxMessage, InboxRow } from "./inbox-rows.ts";
import type { WaNumber } from "./numbers-config.ts";
import { WA_OWNER_ACTIVE_MS } from "./router.ts";

/**
 * The chats of a number as the person reads them on the number page.
 *
 * Rules that this file keeps:
 * - A chat has an id that is made from its address, so no phone number is in a path or an answer. A person is the last
 *   digits of the phone number. The words of a message go out as they are, and a mention only when they name it.
 * - A chat in Keep private is a row with its name and its time. It gives no message, no bot, no count and no quiet period.
 * - The bot of a chat is the one that the router would give the next message to because it has the chat.
 */

/** The most characters of a message in the list. */
const PREVIEW_CHARS = 200;

const FILES: ReadonlySet<string> = new Set(["image", "video", "audio", "voice", "document", "sticker"]);

export interface WhatsAppInboxDeps {
  chats: Pick<ChatStore, "inbox" | "delivery" | "chatsOf">;
  number(id: string): WaNumber | undefined;
  departments(): Departments;
  now(): number;
}

export interface WhatsAppInbox {
  /** The first `limit` rows of the list under one chip. Undefined when there is no such number. */
  list(numberId: string, filter: WhatsAppChatFilter, limit: number): WhatsAppChatPage | undefined;
  /** The newest `limit` messages of one chat. Undefined when there is no such chat. */
  read(numberId: string, id: string, limit: number): WhatsAppMessagePage | undefined;
  /** The person saw the messages up to `seen` of a page. False when there is no such chat. */
  see(numberId: string, id: string, seen: number): boolean;
  /** The address of a chat of the list. Undefined when there is no such chat. */
  chatOf(numberId: string, id: string): string | undefined;
  /** The address of each of these chats that is in the list, by its id. */
  chatsOf(numberId: string, ids: readonly string[]): Map<string, string>;
  /** The stored message of a chat with this id of the page, as a key of the chat store. */
  message(numberId: string, id: string, seq: number): MessageKey | undefined;
}

type Listed = InboxRow & { private: boolean };

/** The digits of a phone number address, also of one that was set apart or names a device. */
const phoneOf = (address: string): string | undefined => /^(\d{4,15})(?:[.:][^@]*)?@s\.whatsapp\.net$/u.exec(address)?.[1];
/** What a text has after the `@` for this address. */
const digitsOf = (address: string): string => address.split("@", 1)[0]!.split(":", 1)[0]!;

export function createWhatsAppInbox({ chats, number: numberOf, departments, now }: WhatsAppInboxDeps): WhatsAppInbox {
  const { inbox, delivery } = chats;

  function phoneEnd(numberId: string, addresses: readonly (string | null)[], chat?: string): string | undefined {
    // The address of a chat that was set apart names the old number of its person. The real address is in the list too.
    const phones = addresses.filter((address): address is string => address !== null && phoneOf(address) !== undefined && !isSetApart(address));
    // A person can have had more than one phone number.
    const current = chat === undefined ? undefined : phones.find((address) => inbox.chatOf(numberId, address) === chat);
    const phone = current ?? phones[0];
    return phone === undefined ? undefined : phoneOf(phone)!.slice(-4);
  }

  /** The end of the phone number of anybody in a chat. Each one is looked up once. */
  function people(numberId: string): (addresses: readonly (string | null)[]) => string | undefined {
    const known = new Map<string, string | undefined>();
    return (addresses) => {
      const key = addresses.join(" ");
      if (!known.has(key)) known.set(key, phoneEnd(numberId, addresses) ?? phoneEnd(numberId, addresses.flatMap((address) => (address === null ? [] : inbox.addressesOf(numberId, address)))));
      return known.get(key);
    };
  }

  function toRecord(message: InboxMessage, who: ReturnType<typeof people>, own: ReadonlySet<string>): WhatsAppMessageRecord {
    const { seq, fromMe, at, kind, deleted, by } = message;
    const end = fromMe ? undefined : who([message.sender, message.senderAlt]);
    const base = { id: String(seq), side: fromMe ? "out" as const : "in" as const, ...(fromMe && by !== null ? { bot: by } : {}), ...(end === undefined ? {} : { phoneEnd: end }), kind, at };
    if (deleted) return { ...base, deleted: true };
    if (FILES.has(kind) && message.file === null && message.text === null) return { ...base, viewOnce: true };
    // A message can mention people that its text does not name. Their digits can be a phone number.
    const named = new Set(Array.from((message.text ?? "").matchAll(/@(\d+)/gu), ([, digits]) => digits!));
    const mentions = message.mentions.filter((address) => named.has(digitsOf(address))).map((address) => {
      const digits = digitsOf(address);
      if (own.has(digits)) return { digits, own: true as const };
      const person = who([address]);
      return { digits, ...(person === undefined ? {} : { phoneEnd: person }) };
    });
    const fileName = cleanWhatsAppFileName(message.file?.name ?? null);
    return {
      ...base,
      ...(message.text === null ? {} : { text: message.text }),
      ...(message.file === null ? {} : { file: fileName === null ? {} : { name: fileName } }),
      ...(mentions.length === 0 ? {} : { mentions }),
    };
  }

  const ownDigits = (numberId: string): Set<string> => new Set((delivery.ownAddresses(numberId) ?? []).map(digitsOf));

  function rowsOf(number: WaNumber): Listed[] {
    // From the few private addresses to their chats: to ask for the addresses of each chat takes long with thousands of them.
    const kept = new Set(number.privateChats.flatMap((address) => [address, ...chats.chatsOf(number.id, address)]));
    return inbox.chats(number.id).map((row) => withPrivate(row, kept.has(row.chat)));
  }

  const withPrivate = (row: InboxRow, isKept: boolean): Listed => (isKept ? { ...row, unread: 0, waiting: false, private: true } : { ...row, private: false });

  const kindOf = ({ kind }: InboxRow): WhatsAppChatRecord["kind"] => (kind === "direct" ? "direct" : kind === "newsletter" ? "channel" : "group");

  function communityOf(number: WaNumber, row: InboxRow): WhatsAppChatRecord["community"] {
    const name = row.parent === null ? null : inbox.title(number.id, row.parent);
    return name ? { id: chatId(number.id, row.parent!), name } : undefined;
  }

  /** The bot that has the chat, while it may still answer there. */
  function botOf(number: WaNumber, { chat, kind, owner }: InboxRow): string | undefined {
    if (!owner || now() - owner.activeAt >= WA_OWNER_ACTIVE_MS) return undefined;
    const state = delivery.chat(number.id, chat);
    const facts = { kind, addresses: [chat, ...state.otherAddresses], isNew: state.isNew };
    return roleIn(number, owner.bot, facts, departments()) === "answers" ? owner.bot : undefined;
  }

  function chatRecord(number: WaNumber, found: Listed, who: ReturnType<typeof people>, own: ReadonlySet<string>): WhatsAppChatRecord {
    const addresses = inbox.addressesOf(number.id, found.chat);
    const row = found.private ? found : withPrivate(found, isPrivate(number, addresses));
    const community = communityOf(number, row);
    const end = row.kind === "direct" ? phoneEnd(number.id, addresses, row.chat) : undefined;
    const base: WhatsAppChatRecord = {
      id: chatId(number.id, row.chat),
      kind: kindOf(row),
      ...(row.kind !== "direct" && row.title !== null ? { title: row.title } : {}),
      ...(end === undefined ? {} : { phoneEnd: end }),
      at: row.at,
      unread: row.unread,
      waiting: row.waiting,
      private: row.private,
      ...(community === undefined ? {} : { community }),
    };
    if (row.private) return base;
    const last = inbox.messages(number.id, row.chat, 1)[0];
    const bot = botOf(number, row);
    return {
      ...base,
      ...(bot === undefined ? {} : { bot }),
      ...(row.quietUntil !== null && row.quietUntil > now() ? { quietUntil: row.quietUntil } : {}),
      ...(last === undefined ? {} : { last: toRecord({ ...last, text: last.text === null ? null : Array.from(last.text.slice(0, 2 * PREVIEW_CHARS)).slice(0, PREVIEW_CHARS).join("") }, who, own) }),
    };
  }

  const find = (number: WaNumber, id: string): Listed | undefined => rowsOf(number).find(({ chat }) => chatId(number.id, chat) === id);

  function message(numberId: string, id: string, seq: number): MessageKey | undefined {
    const number = numberOf(numberId), row = number && find(number, id);
    if (!number || !row || row.private) return undefined;
    const found = inbox.message(numberId, row.chat, seq);
    return found && { numberId, chat: row.chat, ...found };
  }

  return {
    list(numberId, filter, limit) {
      const number = numberOf(numberId);
      if (!number) return undefined;
      const rows = rowsOf(number).map((row) => ({ row, kind: kindOf(row), at: row.at, unread: row.unread, waiting: row.waiting, community: communityOf(number, row) }));
      const entries = inboxEntries(rows, filter);
      const who = people(numberId), own = ownDigits(numberId);
      const shown = entries.slice(0, limit).flatMap((entry) => (entry.type === "chat" ? [entry.chat] : entry.chats));
      return { chats: shown.map(({ row }) => chatRecord(number, row, who, own)), more: entries.length > limit };
    },
    read(numberId, id, limit) {
      const number = numberOf(numberId), row = number && find(number, id);
      if (!row) return undefined;
      const who = people(numberId), own = ownDigits(numberId);
      const chat = chatRecord(number, row, who, own);
      const messages = chat.private ? [] : inbox.messages(numberId, row.chat, limit + 1);
      const shown = messages.slice(-limit);
      return {
        chat,
        messages: shown.map((message) => toRecord(message, who, own)),
        more: messages.length > limit,
        ...(!chat.private && inbox.oldest(numberId, row.chat) ? { older: true as const } : {}),
        seen: chat.private ? 0 : inbox.newestUnread(numberId, row.chat),
      };
    },
    see(numberId, id, seen) {
      const number = numberOf(numberId), row = number && find(number, id);
      if (!row) return false;
      inbox.see(numberId, row.chat, seen);
      return true;
    },
    chatOf(numberId, id) {
      const number = numberOf(numberId);
      return number && find(number, id)?.chat;
    },
    chatsOf(numberId, ids) {
      const number = numberOf(numberId), wanted = new Set(ids), found = new Map<string, string>();
      for (const { chat } of number ? rowsOf(number) : []) {
        if (found.size === wanted.size) break;
        const id = chatId(numberId, chat);
        if (wanted.has(id)) found.set(id, chat);
      }
      return found;
    },
    message,
  };
}
