import type { DatabaseSync } from "node:sqlite";

import type { WaMessage } from "../../shared/whatsapp-wire.ts";
import { type ChatAddresses, isSetApart } from "./chat-address.ts";
import type { ChatKind } from "./chat-store.ts";

/**
 * What the person reads in Seira: the rows of the chat list, the newest messages of a chat, and which messages the person
 * did not see yet. It reads `wa/chats.db` and writes only the mark for an unread message.
 *
 * Rules that this file keeps:
 * - A live message of somebody else is unread from the transaction that stores it. Older messages from the phone never are.
 * - It is read when the person opens the chat in Seira, or writes in the chat from their own phone. What a bot does never counts.
 * - A chat in Keep private gives no message. A message past its `expires_at` is not read.
 */

export type InboxRow = {
  chat: string;
  kind: ChatKind;
  title: string | null;
  parent: string | null;
  at: number;
  unread: number;
  waiting: boolean;
  /** The bot that had the chat last, and when it was active there. */
  owner: { bot: string; activeAt: number } | null;
  quietUntil: number | null;
};

export type InboxMessage = {
  seq: number;
  sender: string;
  senderAlt: string | null;
  fromMe: boolean;
  at: number;
  kind: WaMessage["kind"];
  text: string | null;
  file: { name: string | null } | null;
  mentions: string[];
  deleted: boolean;
  /** The bot that sent it. */
  by: string | null;
};

export interface InboxRows {
  /** Every chat of a number that had a message, in no order. A community itself has none. */
  chats(numberId: string): InboxRow[];
  /** The stored message of a chat with this `seq`, as its key for the chat store. */
  message(numberId: string, chat: string, seq: number): { id: string; sender: string } | undefined;
  /** The title of a community. */
  title(numberId: string, chat: string): string | null;
  /** Every address that this chat has or had. */
  addressesOf(numberId: string, chat: string): string[];
  /** The address by which the store has the chat now. */
  chatOf(numberId: string, address: string): string;
  /** The newest `limit` messages of a chat, oldest first. */
  messages(numberId: string, chat: string, limit: number): InboxMessage[];
  /**
   * The oldest message by which the phone finds its place in the chat. Undefined when there is none, for a chat in Keep
   * private, for a channel, and for a chat that was set apart, because nobody knows its person.
   */
  oldest(numberId: string, chat: string): { seq: number; id: string; at: number; fromMe: boolean } | undefined;
  /** The `seq` of the last message that the phone sent as history. 0 when there is none. */
  lastFromHistory(numberId: string, chat: string): number;
  /** The `seq` of the newest unread message, also when it is older than the newest messages. 0 when all are read. */
  newestUnread(numberId: string, chat: string): number;
  /** The person saw the messages of a chat up to `seq`. */
  see(numberId: string, chat: string, seq: number): void;
}

/** The part that the chat store calls inside its own transaction. */
export interface InboxWrites {
  /** A live message was stored for the first time, and no bot sent it. */
  arrived(numberId: string, message: WaMessage, seq: number): void;
}

type Row = Record<string, string | number | null>;

export type InboxRowsDeps = {
  keepPrivate: (numberId: string, chat: string) => boolean;
  now: () => number;
  addresses: Pick<ChatAddresses, "chatOf" | "addressesOf">;
};

export function openInboxRows(db: DatabaseSync, { keepPrivate, now, addresses }: InboxRowsDeps): InboxRows & InboxWrites {
  if (!(db.prepare("PRAGMA table_info(wa_message)").all() as { name: string }[]).some(({ name }) => name === "unseen")) db.exec("ALTER TABLE wa_message ADD COLUMN unseen INTEGER");
  db.exec("CREATE INDEX IF NOT EXISTS wa_message_unseen ON wa_message (number_id, chat_jid, seq) WHERE unseen = 1");

  const kept = "(m.expires_at IS NULL OR m.expires_at > ?)";
  const chats = db.prepare(
    `SELECT c.chat_jid, c.kind, c.title, c.parent_jid, c.last_at, c.waiting, c.owner_bot, c.owner_at, c.quiet_until,
       (SELECT COUNT(*) FROM wa_message m WHERE m.unseen = 1 AND m.number_id = c.number_id AND m.chat_jid = c.chat_jid AND m.deleted = 0 AND ${kept}) AS unread
     FROM wa_chat c WHERE c.number_id = ? AND c.last_at IS NOT NULL AND c.kind <> 'community'`,
  );
  const title = db.prepare("SELECT title FROM wa_chat WHERE number_id = ? AND chat_jid = ?");
  // A notice of the group itself without words says nothing to the person.
  const newest = db.prepare(
    `SELECT seq, sender, sender_alt, from_me, at, kind, text, media_mime, media_name, mentions, deleted, "by" FROM wa_message m
     WHERE number_id = ? AND chat_jid = ? AND ${kept} AND NOT (kind = 'system' AND text IS NULL) ORDER BY at DESC, seq DESC LIMIT ?`,
  );
  // A live edit or delete of a message that Seira never had is stored at its own time, and not at that of the message. A
  // request from there would leave a gap, so it comes last. The id of a call names no message.
  const oldest = db.prepare(
    `SELECT m.seq, m.id, m.at, m.from_me FROM wa_message m JOIN wa_chat c ON c.number_id = m.number_id AND c.chat_jid = m.chat_jid
     WHERE m.number_id = ? AND m.chat_jid = ? AND ${kept} AND m.kind <> 'call' AND c.kind IN ('direct', 'group', 'announcement')
     ORDER BY (m.source = 'live' AND (m.deleted = 1 OR m.edited = 1)), m.at, m.seq LIMIT 1`,
  );
  const lastFromHistory = db.prepare("SELECT MAX(seq) AS seq FROM wa_message WHERE number_id = ? AND chat_jid = ? AND source = 'history'");
  const newestUnread = db.prepare("SELECT MAX(seq) AS seq FROM wa_message WHERE unseen = 1 AND number_id = ? AND chat_jid = ?");
  const message = db.prepare(
    `SELECT id, sender FROM wa_message m WHERE m.number_id = ? AND m.chat_jid = ? AND m.seq = ? AND m.deleted = 0 AND ${kept}`,
  );
  const mark = db.prepare("UPDATE wa_message SET unseen = 1 WHERE seq = ?");
  const see = db.prepare("UPDATE wa_message SET unseen = NULL WHERE unseen = 1 AND number_id = ? AND chat_jid = ? AND seq <= ?");
  const seeUntil = db.prepare("UPDATE wa_message SET unseen = NULL WHERE unseen = 1 AND number_id = ? AND chat_jid = ? AND at <= ?");

  return {
    chats: (numberId) =>
      (chats.all(now(), numberId) as Row[]).map((row) => ({
        chat: String(row.chat_jid),
        kind: row.kind as ChatKind,
        title: row.title as string | null,
        parent: row.parent_jid as string | null,
        at: Number(row.last_at),
        unread: Number(row.unread),
        waiting: row.waiting === 1,
        owner: typeof row.owner_bot === "string" ? { bot: row.owner_bot, activeAt: Number(row.owner_at) } : null,
        quietUntil: row.quiet_until as number | null,
      })),
    message(numberId, named, seq) {
      if (keepPrivate(numberId, named)) return undefined;
      const row = message.get(numberId, addresses.chatOf(numberId, named), seq, now()) as { id: string; sender: string } | undefined;
      return row && { id: String(row.id), sender: String(row.sender) };
    },
    title: (numberId, chat) => (title.get(numberId, chat) as { title: string | null } | undefined)?.title ?? null,
    addressesOf: addresses.addressesOf,
    chatOf: (numberId, address) => addresses.chatOf(numberId, address),
    messages(numberId, named, limit) {
      if (keepPrivate(numberId, named)) return [];
      return (newest.all(numberId, addresses.chatOf(numberId, named), now(), limit) as Row[]).reverse().map((row) => ({
        seq: Number(row.seq),
        sender: String(row.sender),
        senderAlt: row.sender_alt as string | null,
        fromMe: row.from_me === 1,
        at: Number(row.at),
        kind: row.kind as InboxMessage["kind"],
        text: row.text as string | null,
        file: row.media_mime === null ? null : { name: row.media_name as string | null },
        mentions: typeof row.mentions === "string" ? (JSON.parse(row.mentions) as string[]) : [],
        deleted: row.deleted === 1,
        by: row.by as string | null,
      }));
    },
    oldest(numberId, named) {
      const chat = addresses.chatOf(numberId, named);
      if (keepPrivate(numberId, chat) || isSetApart(chat)) return undefined;
      const row = oldest.get(numberId, chat, now()) as Row | undefined;
      return row && { seq: Number(row.seq), id: String(row.id), at: Number(row.at), fromMe: row.from_me === 1 };
    },
    lastFromHistory: (numberId, chat) => Number((lastFromHistory.get(numberId, addresses.chatOf(numberId, chat)) as Row).seq ?? 0),
    newestUnread: (numberId, chat) => Number((newestUnread.get(numberId, addresses.chatOf(numberId, chat)) as Row).seq ?? 0),
    see(numberId, chat, seq) {
      see.run(numberId, addresses.chatOf(numberId, chat), seq);
    },
    arrived(numberId, message, seq) {
      if (message.change !== undefined || message.kind === "system") return;
      if (!message.from_me) return void mark.run(seq);
      // A call from the phone is not a sign that the person read the chat.
      if (message.kind !== "call") seeUntil.run(numberId, message.chat, message.at);
    },
  };
}
