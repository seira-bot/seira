import type { DatabaseSync } from "node:sqlite";

import type { WaMessage } from "../../shared/whatsapp-wire.ts";
import type { ChatAddresses } from "./chat-address.ts";

/**
 * What the server remembers to give each chat to one bot: the messages that no bot has got yet, the bot that has the
 * chat, the quiet period, and the conversation in which that bot works. It lives in `wa/chats.db`, beside the messages.
 *
 * Rules that this file keeps:
 * - A live message of another person is due from the transaction that stores it until `settle`, so a stop of the server
 *   between the two loses no message.
 * - A message that was deleted, that expired, or that belongs to a chat in Keep private is not due and is in no context.
 * - The quiet period starts in the transaction that stores what the person wrote from their own phone.
 * - It holds ids, times and addresses only: that of each chat, and those of the number itself. No column has message text or a name.
 * - Nothing is added for a number that was removed, also when a turn of it still starts or ends.
 */

/** Bots stay quiet in a chat for this long after the person wrote there from their own phone. */
export const WA_QUIET_MS = 30 * 60_000;

/** A number whose phone never finished sending its old chats counts as ready after this time. */
export const WA_HISTORY_WAIT_MS = 24 * 60 * 60_000;

/** `shown`: a line for the bot says that the message came, see `markShown`. */
export type DueMessage = { seq: number; message: WaMessage; shown: boolean };

export type ChatDelivery = {
  /** The chat began after the number was linked. A chat that began before the old chats arrived counts as an old one. */
  isNew: boolean;
  adminsOnly?: boolean;
  owner?: { bot: string; activeAt: number };
  quietUntil?: number;
  /** The chat waits for the person. */
  waiting: boolean;
  /** For a direct chat: every address of the other person that earlier messages gave. */
  otherAddresses: string[];
};

export type ContextLine = { seq: number; sender: string; fromMe: boolean; at: number; kind: string; text: string | null; file: string | null };

export interface DeliveryState {
  /** The chats that have a due message, oldest first. */
  dueChats(): { numberId: string; chat: string }[];
  /** The due messages of a chat, oldest first. */
  due(numberId: string, chat: string): DueMessage[];
  /** A bot has got these messages, or none will. It names each one: a second chat of the person can join while a turn starts. */
  settle(due: readonly Pick<DueMessage, "seq">[]): void;
  /** Call it before the line of a turn is written. After a stop, `due` tells which messages that line was for. */
  markShown(due: readonly Pick<DueMessage, "seq">[]): void;
  chat(numberId: string, chat: string): ChatDelivery;
  /** Up to `limit` messages that end with the message `upTo`, oldest first. `skip` leaves out the newest ones. */
  context(numberId: string, chat: string, upTo: number, limit: number, skip?: number): ContextLine[];
  setOwner(numberId: string, chat: string, bot: string | undefined, at: number): void;
  setWaiting(numberId: string, chat: string, waiting: boolean): void;
  /** Ends the quiet period. False when there is no such chat. */
  endQuiet(numberId: string, chat: string): boolean;
  /** The conversation in which `bot` works on this chat. */
  thread(numberId: string, chat: string, bot: string): string | undefined;
  /** The chat of the conversation `thread` of `bot`. */
  chatOfThread(bot: string, thread: string): { numberId: string; chat: string } | undefined;
  /**
   * Gives the last message of another person to a bot once more, for the bot that just got the chat. With `mentioning`
   * it is the last one that mentions one of these addresses, because no other message starts a turn there. False when
   * it was given again before, so two bots cannot pass one message back and forth. `unanswered` is for a
   * message that no bot got: it only asks that nobody wrote for the number after it, and it does not count as again.
   */
  giveAgain(numberId: string, chat: string, mentioning?: readonly string[], unanswered?: boolean): boolean;
  setThread(numberId: string, chat: string, bot: string, thread: string): void;
  /** For each holder with Take turns, the bot that it picked last. */
  lastPicked(numberId: string): Map<string, string>;
  setLastPicked(numberId: string, holder: string, bot: string): void;
  /** Call it for each number that starts. The first call counts. */
  numberSeen(numberId: string): void;
  /** The phone sent all its old chats, so a chat that is not stored is a new one. */
  knowsOldChats(numberId: string): boolean;
  /** The phone sent all its old chats. */
  historyDone(numberId: string): void;
  /** The addresses of the number itself, or undefined before WhatsApp told them for the first time. */
  ownAddresses(numberId: string): string[] | undefined;
  /** Call it after `numberSeen`. */
  setOwnAddresses(numberId: string, addresses: readonly string[]): void;
  /** When the number was last connected, or undefined when nobody wrote it down. */
  lastSeen(numberId: string): number | undefined;
  /** The number is connected now, or was until now. */
  setLastSeen(numberId: string): void;
}

/** The part that the chat store calls inside its own transactions. */
export interface DeliveryWrites {
  /** A new row of `wa_chat`. `live` is false when old messages or group details made it. */
  chatAdded(numberId: string, chat: string, live: boolean): void;
  /** An old message shows that the chat is not new. */
  chatIsOld(numberId: string, chat: string): void;
  /** A live message was stored for the first time. */
  messageAdded(numberId: string, message: WaMessage, seq: number): void;
}

const CHAT_COLUMNS = { is_new: "INTEGER", owner_bot: "TEXT", owner_at: "INTEGER", quiet_until: "INTEGER", waiting: "INTEGER", given_again: "INTEGER" };

const TABLES = `
  CREATE INDEX IF NOT EXISTS wa_message_due ON wa_message (number_id, chat_jid, seq) WHERE due = 1;
  CREATE TABLE IF NOT EXISTS wa_thread (
    number_id TEXT NOT NULL,
    chat_jid TEXT NOT NULL,
    bot TEXT NOT NULL,
    thread_id TEXT NOT NULL,
    PRIMARY KEY (number_id, chat_jid, bot)
  );
  CREATE TABLE IF NOT EXISTS wa_pick (
    number_id TEXT NOT NULL,
    holder TEXT NOT NULL,
    bot TEXT NOT NULL,
    PRIMARY KEY (number_id, holder)
  );
  CREATE TABLE IF NOT EXISTS wa_number (
    number_id TEXT NOT NULL PRIMARY KEY,
    first_seen INTEGER NOT NULL,
    history_done INTEGER NOT NULL DEFAULT 0
  );
`;
const NUMBER_COLUMNS = { own_addresses: "TEXT", last_seen: "INTEGER" };

type Row = Record<string, string | number | null>;

const strings = (json: unknown): string[] | undefined => (typeof json === "string" ? (JSON.parse(json) as string[]) : undefined);

function toWire(row: Row): WaMessage {
  const expires = row.expires_at, mentions = strings(row.mentions);
  return {
    chat: String(row.chat_jid),
    id: String(row.id),
    sender: String(row.sender),
    ...(row.sender_alt === null ? {} : { sender_alt: String(row.sender_alt) }),
    from_me: row.from_me === 1,
    at: Number(row.at),
    kind: row.kind as WaMessage["kind"],
    ...(row.text === null ? {} : { text: String(row.text) }),
    ...(mentions === undefined ? {} : { mentions }),
    ...(row.media_mime === null ? {} : { media: { mime: String(row.media_mime), size: Number(row.media_size) } }),
    ...(expires === null ? {} : { expires_at: Number(expires) }),
  };
}

export type DeliveryStateOptions = {
  keepPrivate: (numberId: string, chat: string) => boolean;
  now: () => number;
  removed: (numberId: string) => boolean;
  addresses: Pick<ChatAddresses, "chatOf" | "addressesOf">;
};

/** Every method takes any known address of a chat: two chats can become one while a turn runs. */
export function openDeliveryState(db: DatabaseSync, options: DeliveryStateOptions): DeliveryState & DeliveryWrites {
  const { keepPrivate, now, removed } = options;
  const { chatOf, addressesOf } = options.addresses;
  const add = (table: string, column: string, type: string): void => {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!columns.some(({ name }) => name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  };
  add("wa_message", "due", "INTEGER");
  add("wa_message", "shown", "INTEGER");
  for (const [column, type] of Object.entries(CHAT_COLUMNS)) add("wa_chat", column, type);
  db.exec(TABLES);
  for (const [column, type] of Object.entries(NUMBER_COLUMNS)) add("wa_number", column, type);

  const live = "number_id = ? AND chat_jid = ? AND deleted = 0 AND (expires_at IS NULL OR expires_at > ?)";
  const dueRows = db.prepare(`SELECT * FROM wa_message WHERE ${live} AND due = 1 ORDER BY seq`);
  const dueChats = db.prepare("SELECT number_id, chat_jid FROM wa_message WHERE due = 1 AND deleted = 0 AND (expires_at IS NULL OR expires_at > ?) GROUP BY number_id, chat_jid ORDER BY MIN(seq)");
  const settle = db.prepare("UPDATE wa_message SET due = NULL WHERE seq = ?");
  const markShown = db.prepare("UPDATE wa_message SET shown = 1 WHERE seq = ?");
  const chatRow = db.prepare("SELECT kind, admins_only, is_new, owner_bot, owner_at, quiet_until, waiting FROM wa_chat WHERE number_id = ? AND chat_jid = ?");
  const people = db.prepare("SELECT DISTINCT sender, sender_alt FROM wa_message WHERE number_id = ? AND chat_jid = ? AND from_me = 0");
  const contextRows = db.prepare(`SELECT seq, sender, from_me, at, kind, text, media_name, media_mime FROM wa_message WHERE ${live} AND seq <= ? ORDER BY at DESC, seq DESC LIMIT ? OFFSET ?`);
  const setOwner = db.prepare("UPDATE wa_chat SET owner_bot = ?, owner_at = ? WHERE number_id = ? AND chat_jid = ?");
  const setWaiting = db.prepare("UPDATE wa_chat SET waiting = ? WHERE number_id = ? AND chat_jid = ?");
  const endQuiet = db.prepare("UPDATE wa_chat SET quiet_until = NULL WHERE number_id = ? AND chat_jid = ?");
  const startQuiet = db.prepare("UPDATE wa_chat SET quiet_until = MAX(COALESCE(quiet_until, 0), ?), waiting = 0 WHERE number_id = ? AND chat_jid = ?");
  const thread = db.prepare("SELECT thread_id FROM wa_thread WHERE number_id = ? AND chat_jid = ? AND bot = ?");
  const setThread = db.prepare("INSERT OR REPLACE INTO wa_thread (number_id, chat_jid, bot, thread_id) VALUES (?, ?, ?, ?)");
  const threadChat = db.prepare("SELECT number_id, chat_jid FROM wa_thread WHERE bot = ? AND thread_id = ?");
  const lastReceived = db.prepare(`SELECT MAX(seq) AS seq FROM wa_message WHERE ${live} AND from_me = 0 AND source = 'live' AND kind NOT IN ('system', 'call')
    AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(mentions) said JOIN json_each(?) own ON own.value = said.value))`);
  // A message from the history gets its `seq` when it is stored, so only its time tells if it came after the received one.
  const answered = db.prepare(`SELECT 1 FROM wa_message own JOIN wa_message received ON received.seq = ? WHERE own.number_id = received.number_id AND own.chat_jid = received.chat_jid
    AND own.from_me = 1 AND own.kind NOT IN ('system', 'call') AND CASE own.source WHEN 'history' THEN own.at > received.at ELSE own.seq > received.seq END LIMIT 1`);
  const setGivenAgain = db.prepare("UPDATE wa_chat SET given_again = ? WHERE number_id = ? AND chat_jid = ? AND COALESCE(given_again, 0) < ?");
  const picks = db.prepare("SELECT holder, bot FROM wa_pick WHERE number_id = ?");
  const setPick = db.prepare("INSERT OR REPLACE INTO wa_pick (number_id, holder, bot) VALUES (?, ?, ?)");
  const number = db.prepare("SELECT first_seen, history_done FROM wa_number WHERE number_id = ?");
  const addNumber = db.prepare("INSERT OR IGNORE INTO wa_number (number_id, first_seen) VALUES (?, ?)");
  const setHistoryDone = db.prepare("UPDATE wa_number SET history_done = 1 WHERE number_id = ?");
  const ownAddresses = db.prepare("SELECT own_addresses FROM wa_number WHERE number_id = ?");
  const setOwnAddresses = db.prepare("UPDATE wa_number SET own_addresses = ? WHERE number_id = ?");
  const lastSeen = db.prepare("SELECT last_seen FROM wa_number WHERE number_id = ?");
  const setLastSeen = db.prepare("UPDATE wa_number SET last_seen = ? WHERE number_id = ?");
  const setNew = db.prepare("UPDATE wa_chat SET is_new = ? WHERE number_id = ? AND chat_jid = ?");
  const setDue = db.prepare("UPDATE wa_message SET due = 1 WHERE seq = ?");

  const knowsOldChats = (numberId: string): boolean => {
    const row = number.get(numberId) as { first_seen: number; history_done: number } | undefined;
    return row !== undefined && (row.history_done === 1 || now() - row.first_seen > WA_HISTORY_WAIT_MS);
  };

  return {
    chatAdded(numberId, chat, isLive) {
      setNew.run(isLive && knowsOldChats(numberId) ? 1 : 0, numberId, chat);
    },
    chatIsOld(numberId, chat) {
      setNew.run(0, numberId, chat);
    },
    messageAdded(numberId, message, seq) {
      if (message.change !== undefined) return;
      if (!message.from_me) return void setDue.run(seq);
      // The phone can be ahead of this computer. A quiet period never lasts longer than it should.
      if (message.kind !== "system" && message.kind !== "call") startQuiet.run(Math.min(message.at, now()) + WA_QUIET_MS, numberId, message.chat);
    },
    dueChats: () =>
      (dueChats.all(now()) as { number_id: string; chat_jid: string }[])
        .map((row) => ({ numberId: row.number_id, chat: row.chat_jid }))
        .filter(({ numberId, chat }) => !keepPrivate(numberId, chat)),
    due: (numberId, chat) => (keepPrivate(numberId, chat) ? [] : (dueRows.all(numberId, chatOf(numberId, chat), now()) as Row[]).map((row) => ({ seq: Number(row.seq), message: toWire(row), shown: row.shown === 1 }))),
    settle(due) {
      for (const { seq } of due) settle.run(seq);
    },
    markShown(due) {
      for (const { seq } of due) markShown.run(seq);
    },
    chat(numberId, named) {
      const chat = chatOf(numberId, named);
      const row = chatRow.get(numberId, chat) as Row | undefined;
      const addresses = row?.kind === "direct" ? (people.all(numberId, chat) as Row[]).flatMap((person) => [person.sender, person.sender_alt]).concat(addressesOf(numberId, chat)) : [];
      return {
        isNew: row?.is_new === 1,
        waiting: row?.waiting === 1,
        otherAddresses: [...new Set(addresses.filter((address): address is string => typeof address === "string"))],
        ...(row === undefined || row.admins_only === null ? {} : { adminsOnly: row.admins_only === 1 }),
        ...(typeof row?.owner_bot === "string" ? { owner: { bot: row.owner_bot, activeAt: Number(row.owner_at) } } : {}),
        ...(typeof row?.quiet_until === "number" ? { quietUntil: row.quiet_until } : {}),
      };
    },
    context(numberId, chat, upTo, limit, skip = 0) {
      if (keepPrivate(numberId, chat)) return [];
      return (contextRows.all(numberId, chatOf(numberId, chat), now(), upTo, limit, skip) as Row[]).reverse().map((row) => ({
        seq: Number(row.seq),
        sender: String(row.sender),
        fromMe: row.from_me === 1,
        at: Number(row.at),
        kind: String(row.kind),
        text: row.text === null ? null : String(row.text),
        file: row.media_mime === null ? null : String(row.media_name ?? row.media_mime),
      }));
    },
    setOwner(numberId, chat, bot, at) {
      setOwner.run(bot ?? null, bot === undefined ? null : at, numberId, chatOf(numberId, chat));
    },
    setWaiting(numberId, chat, waiting) {
      setWaiting.run(waiting ? 1 : 0, numberId, chatOf(numberId, chat));
    },
    endQuiet: (numberId, chat) => Number(endQuiet.run(numberId, chatOf(numberId, chat)).changes) > 0,
    thread: (numberId, chat, bot) => (thread.get(numberId, chatOf(numberId, chat), bot) as { thread_id: string } | undefined)?.thread_id,
    chatOfThread(bot, id) {
      const rows = threadChat.all(bot, id) as { number_id: string; chat_jid: string }[];
      return rows.length === 1 ? { numberId: rows[0]!.number_id, chat: rows[0]!.chat_jid } : undefined;
    },
    giveAgain(numberId, named, mentioning, unanswered = false) {
      const chat = chatOf(numberId, named);
      const own = mentioning === undefined ? null : JSON.stringify(mentioning);
      const { seq } = lastReceived.get(numberId, chat, now(), own, own) as { seq: number | null };
      if (seq === null) return false;
      if (unanswered ? answered.get(seq) !== undefined : Number(setGivenAgain.run(seq, numberId, chat, seq).changes) === 0) return false;
      setDue.run(seq);
      return true;
    },
    setThread(numberId, chat, bot, id) {
      if (!removed(numberId)) setThread.run(numberId, chatOf(numberId, chat), bot, id);
    },
    lastPicked: (numberId) => new Map((picks.all(numberId) as { holder: string; bot: string }[]).map((row) => [row.holder, row.bot])),
    setLastPicked(numberId, holder, bot) {
      if (!removed(numberId)) setPick.run(numberId, holder, bot);
    },
    numberSeen(numberId) {
      if (!removed(numberId)) addNumber.run(numberId, now());
    },
    knowsOldChats,
    historyDone(numberId) {
      if (removed(numberId)) return;
      addNumber.run(numberId, now());
      setHistoryDone.run(numberId);
    },
    ownAddresses: (numberId) => strings((ownAddresses.get(numberId) as Row | undefined)?.own_addresses),
    setOwnAddresses(numberId, addresses) {
      setOwnAddresses.run(JSON.stringify(addresses), numberId);
    },
    lastSeen: (numberId) => (lastSeen.get(numberId) as { last_seen: number | null } | undefined)?.last_seen ?? undefined,
    setLastSeen(numberId) {
      setLastSeen.run(now(), numberId);
    },
  };
}
