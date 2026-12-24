import type { DatabaseSync } from "node:sqlite";

import type { WaMessage } from "../../shared/whatsapp-wire.ts";
import { type ActivityRow, type OutboxMessage, type Prepared, type SentMessage, type SettledSend, startOfDay, startOfNextDay } from "./outbox-types.ts";

/**
 * What bots sent, beside the messages in `wa/chats.db`.
 *
 * Rules that this file keeps:
 * - A message of a bot is in the store, with its id, before the engine gets it. When WhatsApp sends it back as a
 *   message of the number, also before the engine says that it left, only the id tells it from what the person typed.
 * - The place in the daily limit is taken in the same transaction, so two sends at one time or a restart in between
 *   cannot start more chats than the limit.
 * - A send that failed keeps its id for a week: the message can still come back.
 * - Besides the message itself, a row holds ids and times only. The activity has no text, name or phone number.
 */

/** How long the id of a sent message is kept. WhatsApp sends a message back within minutes. */
const KEEP_IDS_MS = 7 * 24 * 60 * 60_000;

const TABLES = `
  CREATE TABLE IF NOT EXISTS wa_sent (
    number_id TEXT NOT NULL,
    id TEXT NOT NULL,
    chat_jid TEXT NOT NULL,
    bot TEXT NOT NULL,
    at INTEGER NOT NULL,
    came_back INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (number_id, id)
  );
  CREATE TABLE IF NOT EXISTS wa_start (
    number_id TEXT NOT NULL,
    chat_jid TEXT NOT NULL,
    at INTEGER NOT NULL,
    id TEXT NOT NULL,
    PRIMARY KEY (number_id, chat_jid, at)
  );
`;

export interface Outbox {
  /** Stores a message that a bot is about to send. With `dailyLimit` the message starts a chat and takes a place of the day. */
  prepare(message: OutboxMessage): Prepared;
  /** When the number can start a chat again, or undefined when it can start this one now. It takes no place. */
  limitReached(numberId: string, chat: string, dailyLimit: number): number | undefined;
  /**
   * The end of a send. `failed`: WhatsApp did not take it, and the place in the limit stays taken. `never_left`: the
   * engine did not get it, so the place is free again. True when the message is in the chat after all.
   */
  settle(numberId: string, id: string, end: SettledSend): boolean;
  /** A message that a bot sent and that is not deleted. */
  sent(numberId: string, chat: string, id: string): SentMessage | undefined;
  /** The id that WhatsApp has for a message of the number, by its place in the store. */
  messageId(numberId: string, chat: string, seq: number): string | undefined;
  /** Every chat of a number, the newest first. */
  chats(numberId: string): string[];
  /** A line of the activity, with ids only. */
  note(numberId: string, event: ActivityRow["event"], detail: string): void;
  activity(numberId: string, limit?: number): ActivityRow[];
}

/** The part that the chat store calls inside its own transactions. */
export interface OutboxWrites {
  /** The chat that a bot sent the message with this id to. */
  sentTo(numberId: string, id: string): string | undefined;
  /** A message of the number arrived. Returns the bot when a bot sent it. */
  cameBack(numberId: string, id: string): string | undefined;
}

type Row = Record<string, string | number | null>;

export type OutboxDeps = {
  db: DatabaseSync;
  now: () => number;
  keepPrivate: (numberId: string, chat: string) => boolean;
  inTransaction: <T>(work: () => T) => T;
  /** Stores a live message inside the running transaction. False when the store dropped it. */
  store(numberId: string, bot: string, message: WaMessage): boolean;
  /** Removes one message with its search row. */
  remove(seq: number): void;
  removed(numberId: string): boolean;
};

/** The other parts of the store name these columns, so this comes first. */
export function createOutboxTables(db: DatabaseSync): void {
  if (!(db.prepare("PRAGMA table_info(wa_message)").all() as { name: string }[]).some(({ name }) => name === "by")) db.exec(`ALTER TABLE wa_message ADD COLUMN "by" TEXT`);
  db.exec(TABLES);
}

export function openOutbox({ db, now, keepPrivate, inTransaction, store, remove, removed }: OutboxDeps): Outbox & OutboxWrites {
  const putSent = db.prepare("INSERT INTO wa_sent (number_id, id, chat_jid, bot, at) VALUES (?, ?, ?, ?, ?)");
  const getSent = db.prepare("SELECT chat_jid, bot, came_back FROM wa_sent WHERE number_id = ? AND id = ?");
  const setBack = db.prepare("UPDATE wa_sent SET came_back = 1 WHERE number_id = ? AND id = ?");
  const prune = db.prepare("DELETE FROM wa_sent WHERE at < ?");
  const starts = db.prepare("SELECT COUNT(DISTINCT chat_jid) AS count, MAX(chat_jid = ?) AS known FROM wa_start WHERE number_id = ? AND at >= ?");
  const putStart = db.prepare("INSERT OR IGNORE INTO wa_start (number_id, chat_jid, at, id) VALUES (?, ?, ?, ?)");
  const dropStart = db.prepare("DELETE FROM wa_start WHERE number_id = ? AND id = ?");
  const startedBy = db.prepare("SELECT 1 FROM wa_start WHERE number_id = ? AND id = ?");
  const ownRow = db.prepare(`SELECT seq, chat_jid, at, "by", deleted FROM wa_message WHERE number_id = ? AND chat_jid = ? AND id = ? AND from_me = 1`);
  const idBySeq = db.prepare("SELECT id FROM wa_message WHERE number_id = ? AND chat_jid = ? AND seq = ? AND from_me = 1");
  const hasMessage = db.prepare("SELECT 1 FROM wa_message WHERE number_id = ? AND chat_jid = ? LIMIT 1");
  const dropChat = db.prepare("DELETE FROM wa_chat WHERE number_id = ? AND chat_jid = ?");
  const allChats = db.prepare("SELECT chat_jid FROM wa_chat WHERE number_id = ? ORDER BY COALESCE(last_at, 0) DESC, chat_jid");
  const putLog = db.prepare("INSERT INTO wa_log (at, number_id, event, detail) VALUES (?, ?, ?, ?)");
  const readLog = db.prepare("SELECT at, event, detail FROM wa_log WHERE number_id = ? AND event IN ('sent', 'unsent', 'handoff', 'given') ORDER BY rowid DESC LIMIT ?");

  function dropMessage(numberId: string, chat: string, id: string): void {
    const row = ownRow.get(numberId, chat, id) as Row | undefined;
    if (row) remove(Number(row.seq));
    // The chat was made for this message only.
    if (startedBy.get(numberId, id) && !hasMessage.get(numberId, chat)) dropChat.run(numberId, chat);
  }

  function limitReached(numberId: string, chat: string, dailyLimit: number): number | undefined {
    const at = now();
    const { count, known } = starts.get(chat, numberId, startOfDay(at)) as { count: number; known: number | null };
    return known !== 1 && count >= dailyLimit ? startOfNextDay(at) : undefined;
  }

  return {
    limitReached,
    prepare({ numberId, chat, id, bot, text, self, expiresInMs, dailyLimit }) {
      return inTransaction((): Prepared => {
        if (removed(numberId)) return { ok: false, reason: "gone" };
        const at = now();
        prune.run(at - KEEP_IDS_MS);
        if (dailyLimit !== undefined) {
          const againAt = limitReached(numberId, chat, dailyLimit);
          if (againAt !== undefined) return { ok: false, reason: "limit", againAt };
          putStart.run(numberId, chat, at, id);
        }
        putSent.run(numberId, id, chat, bot, at);
        const kept = store(numberId, bot, { chat, id, sender: self, from_me: true, at, kind: "text", text, ...(expiresInMs ? { expires_at: at + expiresInMs } : {}) });
        if (!kept) throw new Error("The message could not be stored.");
        return { ok: true };
      });
    },
    settle(numberId, id, end) {
      return inTransaction(() => {
        const sent = getSent.get(numberId, id) as Row | undefined;
        if (!sent) return false;
        if (end === "sent" || sent.came_back === 1) {
          putLog.run(now(), numberId, "sent", String(sent.bot));
          return true;
        }
        dropMessage(numberId, String(sent.chat_jid), id);
        if (end === "never_left") dropStart.run(numberId, id);
        return false;
      });
    },
    sentTo: (numberId, id) => (getSent.get(numberId, id) as { chat_jid: string } | undefined)?.chat_jid,
    cameBack(numberId, id) {
      const sent = getSent.get(numberId, id) as Row | undefined;
      if (!sent) return undefined;
      setBack.run(numberId, id);
      return String(sent.bot);
    },
    sent(numberId, chat, id) {
      if (keepPrivate(numberId, chat)) return undefined;
      const row = ownRow.get(numberId, chat, id) as Row | undefined;
      return row && typeof row.by === "string" && row.deleted !== 1 ? { bot: row.by, at: Number(row.at) } : undefined;
    },
    messageId: (numberId, chat, seq) => (idBySeq.get(numberId, chat, seq) as { id: string } | undefined)?.id,
    chats: (numberId) => (allChats.all(numberId) as { chat_jid: string }[]).map((row) => row.chat_jid),
    note(numberId, event, detail) {
      putLog.run(now(), numberId, event, detail);
    },
    activity: (numberId, limit = 100) => (readLog.all(numberId, limit) as Row[]).map((row) => ({ at: Number(row.at), event: String(row.event) as ActivityRow["event"], detail: String(row.detail ?? "") })),
  };
}
