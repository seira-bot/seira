import { chmodSync, closeSync, existsSync, openSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import type { WaMessage, WaPollVote, WaReaction } from "../../shared/whatsapp-wire.ts";
import { ensurePrivateDir } from "../data-dir.ts";
import { isSamePerson, openChatAddresses, openChatMove, type Person } from "./chat-address.ts";
import { type DeliveryState, openDeliveryState } from "./delivery-state.ts";
import { type ImportProgress, openImportProgress } from "./import-progress.ts";
import { type InboxRows, openInboxRows } from "./inbox-rows.ts";
import { createOutboxTables, type Outbox, openOutbox } from "./outbox.ts";

/**
 * The store of WhatsApp chats: `wa/chats.db`, owned by the server.
 *
 * Rules that this file keeps:
 * - A message is in one transaction before `store` returns. The caller answers the engine only after that.
 * - A chat in Keep private keeps its chat row and `last_at` only: no text, media, reaction, vote or member.
 *   `makePrivate` removes what a chat held before it went to Keep private, and reads never return a private chat.
 *   After `endPrivate` only messages from then on are stored, also when the phone sends its older messages again. The
 *   address keeps that moment, and not the chat: a chat can learn later that it has the address. So older messages of another
 *   person who had the same phone number are not stored either.
 * - A community keeps no message. When a chat becomes a community, `upsertGroup` removes the messages it stored before.
 * - A message past its `expires_at` is not read, also before the purge job removes it, and one that arrives already past
 *   it is not stored.
 * - Status updates, and messages of a community, are never written.
 * - An edit or a delete for everyone changes only the message of the author that it names. The phone-number address and
 *   the LID of a person are one author. A delete by a group admin names the author of the deleted message, not the
 *   admin. When the author has an address that the store cannot match, the message stays.
 * - Both addresses of a person name one direct chat (`chat-address.ts`), also for Keep private.
 * - One person, with either address, has at most one reaction on a message and one vote in a poll: the newest one by
 *   `at`. Taking it back leaves an empty row with its time, so an older one that arrives late does not bring it back.
 * - A message that is deleted for everyone or expired has no reaction and no vote.
 * - `removeNumber` deletes every row of a number and its search rows. Nothing is written for that number after it, also when
 *   a history import still runs.
 * - After `removeNumber` or `makePrivate`, and then `clearRemovedText`, the file and its write-ahead log hold no text of the number or the chat. After any other deletion they can still
 *   hold parts of it: `secure_delete` clears the place of the row, but not an older copy that a page split left behind, and
 *   the search index keeps the words until SQLite merges it.
 * - The log table has no message text, no contact name and no phone number.
 * - Mode 600 on the file, mode 700 on its folders, also when they already exist (Linux and macOS).
 */

/** The most messages that one `storeMany` call writes in one transaction. */
export const HISTORY_BATCH_MESSAGES = 500;

/** How the store learns that a chat is in Keep private. The rule records come in a later slice. */
export type KeepPrivate = (numberId: string, chat: string) => boolean;

export type ChatStoreOptions = {
  /** The `wa/` folder. The store makes it, and `wa/media/` under it, with mode 700. */
  dir: string;
  keepPrivate?: KeepPrivate;
  now?: () => number;
};

export type ChatKind = "direct" | "group" | "community" | "announcement" | "newsletter";

/** Where a message came from: live from WhatsApp, or older messages that the phone sent. */
export type MessageSource = "live" | "history";

/**
 * - `stored`: the message is in a durable transaction. It can have replaced the notice of a message that was unreadable.
 * - `duplicate`: the same message was already stored. Nothing changed.
 * - `discarded`: dropped on purpose and no body kept (Keep private, status update, community, or a reaction or a vote that is
 *   older than the stored one or belongs to a message that is gone).
 */
export type StoreOutcome = "stored" | "duplicate" | "discarded";

export type StoreResult = {
  outcome: StoreOutcome;
  /** SHA-256 of media that no stored message uses any more. The media cache deletes these files. */
  droppedMedia: string[];
};

export type ExpiredPurge = {
  /** Messages that this call removed. */
  removed: number;
  /** SHA-256 of media that no stored message uses any more. */
  droppedMedia: string[];
  /** True when the call hit its limit, so more expired messages can wait. */
  more: boolean;
};

export type GroupDetails = {
  chat: string;
  kind: "group" | "community" | "announcement";
  title?: string;
  parent?: string;
  memberCount?: number;
  weAdmin?: boolean;
  adminsOnly?: boolean;
  ephemeralSecs?: number;
  members?: { member: string; role: "member" | "admin" | "owner" }[];
};

export type NewsletterDetails = {
  chat: string;
  title?: string;
  weAdmin?: boolean;
  post?: WaMessage;
  /** The number of reactions to `post`, per emoji. Replaces the counts that were stored before. */
  reactions?: ReactionCount[];
};

export type ReactionCount = { emoji: string; count: number };

export type StoredMessage = {
  numberId: string;
  chat: string;
  id: string;
  sender: string;
  fromMe: boolean;
  at: number;
  kind: string;
  text: string | null;
  quoted: string | null;
  source: MessageSource;
  expiresAt: number | null;
  edited: boolean;
  deleted: boolean;
  /** The reaction counts of a channel post. Empty for every other message. */
  reactions: ReactionCount[];
  /** The bot that sent it. Missing when a person did. */
  by?: string;
};

/** Names one stored message. Two people can use the same message id in a chat. */
export type MessageKey = Pick<StoredMessage, "numberId" | "chat" | "id" | "sender">;

/** The file of a message. `name` and `mime` are what the sender wrote. */
export type StoredMedia = {
  mime: string;
  /** What the sender says about the size, in bytes. */
  size: number;
  name: string | null;
  sha256: string | null;
  /** The handle of the engine for a `download`. */
  ref: string | null;
};

export type StoredChat = {
  numberId: string;
  chat: string;
  kind: ChatKind;
  title: string | null;
  parent: string | null;
  lastAt: number | null;
  /** The number is an admin of the group or the channel. Undefined when WhatsApp did not say. */
  weAdmin?: boolean;
  /** Messages in the chat disappear after this time. */
  ephemeralSecs?: number;
};

export interface ChatStore {
  /** The file of the database, for the backup. */
  readonly file: string;
  /** The folder of the media cache. */
  readonly mediaDir: string;
  /** Which messages still have to go to a bot, and which bot has a chat. */
  readonly delivery: DeliveryState;
  /** What bots send. */
  readonly outbox: Outbox;
  /** How far the import of older messages is. */
  readonly imports: ImportProgress;
  /** What the person reads: the chat list, the messages of a chat, and what is unread. */
  readonly inbox: InboxRows;
  store(numberId: string, message: WaMessage, source: MessageSource): StoreResult;
  /**
   * Stores up to `HISTORY_BATCH_MESSAGES` messages in one transaction, with the same rules as `store`. The outcome is
   * `stored` when any message was stored, else `duplicate` when any was a copy, else `discarded`. If one message fails,
   * none of the batch is written and the error reaches the caller. More messages than the limit throw a `RangeError`.
   */
  storeMany(numberId: string, messages: readonly WaMessage[], source: MessageSource): StoreResult;
  /**
   * Stores the reaction that a person has on a message, or that the person took it back. The message can be missing: it
   * can arrive later, or be older than the link. `last_at` of the chat does not change.
   */
  storeReaction(numberId: string, reaction: WaReaction): StoreOutcome;
  /** Stores what a person chooses in a poll, with the same rules as `storeReaction`. */
  storeVote(numberId: string, vote: WaPollVote): StoreOutcome;
  /**
   * Removes the messages whose `expires_at` has passed, at most `limit` of them (default `HISTORY_BATCH_MESSAGES`), with
   * their search rows, reactions and poll votes, in one transaction. `droppedMedia` lists the media that is now unused.
   */
  purgeExpired(limit?: number): ExpiredPurge;
  /**
   * Stores the details of a group. When the chat becomes a community, the messages, search rows, reactions and votes
   * that it held before are removed in the same transaction, and `droppedMedia` lists the media that is now unused.
   */
  upsertGroup(numberId: string, details: GroupDetails): Pick<StoreResult, "droppedMedia">;
  /**
   * Stores the details of a channel, and its post with the reaction counts, in one transaction. The outcome is that of
   * the post, or `stored` when only the counts or the details changed.
   */
  storeNewsletter(numberId: string, details: NewsletterDetails): StoreResult;
  /**
   * The privacy transition: call it when a chat goes to Keep private. In one transaction it removes the messages,
   * search rows, reactions, votes and members of the chat, and keeps the chat row and `last_at`.
   * `droppedMedia` lists the media that is now unused, for the media cache. Delete those files, and then call
   * `clearRemovedText`. A second call is safe.
   */
  makePrivate(numberId: string, chat: string): Pick<StoreResult, "droppedMedia">;
  /** Call it before these addresses leave Keep private: what was written there before this moment is never stored. */
  endPrivate(numberId: string, addresses: readonly string[]): void;
  /**
   * Deletes every row of a number, also its log and search rows, in one transaction. It covers every table of the database
   * that has a `number_id` column. The rows of other numbers stay.
   * `droppedMedia` lists the media that no number uses any more. The store drops everything that still arrives for this id,
   * so an id is never used again. A second call is safe.
   * Delete those files, and then call `clearRemovedText`.
   */
  removeNumber(numberId: string): Pick<StoreResult, "droppedMedia">;
  /**
   * Rewrites the whole file after `removeNumber` or `makePrivate`, so no removed text stays in it. This blocks the server while it
   * runs, and it needs free disk space. It throws when it fails or when a reader blocks it: call it again then. It does not
   * repeat a rewrite that succeeded.
   */
  clearRemovedText(): void;
  /** Text that `makePrivate` removed can still be in the file, also after a restart: `clearRemovedText` did not end well yet. */
  hasRemovedText(): boolean;
  /** The stored address of the chat that this address names now. An address that is not known is its own chat. */
  chatOf(numberId: string, address: string): string;
  /** The stored addresses of every chat that has or had this address. More than one: the phone number can have moved. */
  chatsOf(numberId: string, address: string): string[];
  chat(numberId: string, chat: string): StoredChat | undefined;
  messages(numberId: string, chat: string): StoredMessage[];
  /** The file of a message that `messages` returns now, so not of a private, deleted or expired one. */
  media(message: MessageKey): StoredMedia | undefined;
  /** If any stored message has this file. */
  usesMedia(sha256: string): boolean;
  /** `inChat` leaves out the messages of other chats before the limit counts. */
  search(numberId: string, query: string, limit?: number, inChat?: (chat: string) => boolean): StoredMessage[];
  close(): void;
}

const SCHEMA = `
  CREATE TABLE IF NOT EXISTS wa_chat (
    number_id TEXT NOT NULL,
    chat_jid TEXT NOT NULL,
    kind TEXT NOT NULL,
    title TEXT,
    parent_jid TEXT,
    member_count INTEGER,
    we_admin INTEGER,
    admins_only INTEGER,
    ephemeral_secs INTEGER,
    last_at INTEGER,
    PRIMARY KEY (number_id, chat_jid)
  );
  CREATE TABLE IF NOT EXISTS wa_contact (
    number_id TEXT NOT NULL,
    jid TEXT NOT NULL,
    name TEXT,
    PRIMARY KEY (number_id, jid)
  );
  CREATE TABLE IF NOT EXISTS wa_member (
    number_id TEXT NOT NULL,
    chat_jid TEXT NOT NULL,
    member TEXT NOT NULL,
    role TEXT NOT NULL,
    PRIMARY KEY (number_id, chat_jid, member)
  );
  CREATE TABLE IF NOT EXISTS wa_message (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    number_id TEXT NOT NULL,
    chat_jid TEXT NOT NULL,
    id TEXT NOT NULL,
    sender TEXT NOT NULL,
    sender_alt TEXT,
    from_me INTEGER NOT NULL,
    at INTEGER NOT NULL,
    kind TEXT NOT NULL,
    text TEXT,
    quoted TEXT,
    mentions TEXT,
    media_mime TEXT,
    media_size INTEGER,
    media_name TEXT,
    media_sha256 TEXT,
    media_ref TEXT,
    reactions TEXT,
    source TEXT NOT NULL,
    expires_at INTEGER,
    edited INTEGER NOT NULL DEFAULT 0,
    deleted INTEGER NOT NULL DEFAULT 0,
    UNIQUE (number_id, chat_jid, id, sender)
  );
  CREATE INDEX IF NOT EXISTS wa_message_chat_at ON wa_message (number_id, chat_jid, at);
  CREATE INDEX IF NOT EXISTS wa_message_expires ON wa_message (expires_at) WHERE expires_at IS NOT NULL;
  CREATE INDEX IF NOT EXISTS wa_message_media ON wa_message (media_sha256) WHERE media_sha256 IS NOT NULL;
  CREATE TABLE IF NOT EXISTS wa_reaction (
    number_id TEXT NOT NULL,
    chat_jid TEXT NOT NULL,
    message_id TEXT NOT NULL,
    sender TEXT NOT NULL,
    emoji TEXT NOT NULL,
    at INTEGER NOT NULL,
    sender_alt TEXT,
    PRIMARY KEY (number_id, chat_jid, message_id, sender)
  );
  CREATE TABLE IF NOT EXISTS wa_vote (
    number_id TEXT NOT NULL,
    chat_jid TEXT NOT NULL,
    poll_id TEXT NOT NULL,
    voter TEXT NOT NULL,
    choice TEXT NOT NULL,
    at INTEGER NOT NULL,
    voter_alt TEXT,
    PRIMARY KEY (number_id, chat_jid, poll_id, voter)
  );
  CREATE TABLE IF NOT EXISTS wa_private_end (
    number_id TEXT NOT NULL,
    address TEXT NOT NULL,
    until INTEGER NOT NULL,
    PRIMARY KEY (number_id, address)
  );
  CREATE TABLE IF NOT EXISTS wa_rewrite (due INTEGER NOT NULL PRIMARY KEY);
  CREATE VIRTUAL TABLE IF NOT EXISTS wa_message_fts USING fts5(text, tokenize = 'unicode61');
  CREATE TABLE IF NOT EXISTS wa_log (
    at INTEGER NOT NULL,
    number_id TEXT NOT NULL,
    event TEXT NOT NULL,
    detail TEXT
  );
  CREATE INDEX IF NOT EXISTS wa_log_number ON wa_log (number_id) WHERE event IN ('sent', 'unsent', 'handoff');
`;

/** The server of a JID, after the `@`. */
function serverOf(jid: string): string {
  return jid.slice(jid.lastIndexOf("@") + 1);
}

/** A status update (a story) has its own pseudo chat. Seira never stores it. */
export function isStatusUpdate(chat: string): boolean {
  return chat === "status@broadcast";
}

function kindOfJid(chat: string): ChatKind {
  const server = serverOf(chat);
  if (server === "g.us") return "group";
  if (server === "newsletter") return "newsletter";
  return "direct";
}

const asFlag = (value: boolean | undefined): number | null => (value === undefined ? null : value ? 1 : 0);

function secureFile(file: string): void {
  if (process.platform === "win32") return;
  chmodSync(file, 0o600);
}

type Row = Record<string, unknown>;

/** If a stored message has the author that `message` names. */
function hasAuthor(row: Row, message: WaMessage): boolean {
  // `from_me` tells the two people of a direct chat apart, and it finds the messages of the number in every chat.
  const sameSide = (row.from_me === 1) === message.from_me && (message.from_me || kindOfJid(message.chat) === "direct");
  return sameSide || isSamePerson(row as Person, message);
}

/** The engine could not read the message, so the row says only that there is one. An edit can have given it a text. */
function isNotice(row: Row): boolean {
  return row.kind === "unsupported" && row.text === null && row.deleted !== 1;
}

function toMessage(row: Row): StoredMessage {
  return {
    numberId: String(row.number_id),
    chat: String(row.chat_jid),
    id: String(row.id),
    sender: String(row.sender),
    fromMe: row.from_me === 1,
    at: Number(row.at),
    kind: String(row.kind),
    text: row.text === null ? null : String(row.text),
    quoted: row.quoted === null ? null : String(row.quoted),
    source: row.source === "history" ? "history" : "live",
    expiresAt: row.expires_at === null ? null : Number(row.expires_at),
    edited: row.edited === 1,
    deleted: row.deleted === 1,
    reactions: typeof row.reactions === "string" ? (JSON.parse(row.reactions) as ReactionCount[]) : [],
    ...(typeof row.by === "string" ? { by: row.by } : {}),
  };
}

export function openChatStore(options: ChatStoreOptions): ChatStore {
  const now = options.now ?? Date.now;
  const mediaDir = join(options.dir, "media");
  // Owner-only also when the data folder setting lets the group in: chats are never shared with a group.
  ensurePrivateDir(options.dir, { groupAccess: false });
  ensurePrivateDir(mediaDir, { groupAccess: false });
  const file = join(options.dir, "chats.db");
  // Owner-only mode, also repairing a file that an earlier umask left open.
  closeSync(openSync(file, "a", 0o600));
  secureFile(file);

  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = FULL");
  db.exec("PRAGMA secure_delete = ON");
  db.exec(SCHEMA);
  for (const [table, column] of [["wa_message", "sender_alt"], ["wa_message", "reactions"], ["wa_reaction", "sender_alt"], ["wa_vote", "voter_alt"]]) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!columns.some(({ name }) => name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} TEXT`);
  }
  if (!(db.prepare("PRAGMA table_info(wa_chat)").all() as { name: string }[]).some(({ name }) => name === "wiped")) db.exec("ALTER TABLE wa_chat ADD COLUMN wiped INTEGER");
  createOutboxTables(db);
  const addresses = openChatAddresses(db);
  const { chatOf } = addresses;
  const keepPrivate: KeepPrivate = (numberId, chat) =>
    options.keepPrivate !== undefined && addresses.addressesOf(numberId, chat).some((address) => options.keepPrivate!(numberId, address));
  const removedNumbers = new Set<string>();
  const delivery = openDeliveryState(db, { keepPrivate, now, removed: (numberId) => removedNumbers.has(numberId), addresses });
  const inbox = openInboxRows(db, { keepPrivate, now, addresses });
  const moveChat = openChatMove(db);
  for (const sidecar of [`${file}-wal`, `${file}-shm`]) if (existsSync(sidecar)) secureFile(sidecar);

  const chatKind = db.prepare("SELECT kind FROM wa_chat WHERE number_id = ? AND chat_jid = ?");
  const upsertChat = db.prepare(
    `INSERT INTO wa_chat (number_id, chat_jid, kind, last_at) VALUES (?, ?, ?, ?)
     ON CONFLICT (number_id, chat_jid) DO UPDATE SET last_at = MAX(COALESCE(last_at, 0), excluded.last_at)`,
  );
  const findById = db.prepare("SELECT * FROM wa_message WHERE number_id = ? AND chat_jid = ? AND id = ?");
  const firstAt = db.prepare("SELECT MIN(at) AS at FROM wa_message WHERE number_id = ? AND chat_jid = ? AND NOT (source = 'history' AND kind = 'call')");
  const insertMessage = db.prepare(
    `INSERT INTO wa_message (number_id, chat_jid, id, sender, sender_alt, from_me, at, kind, text, quoted, mentions,
       media_mime, media_size, media_name, media_sha256, media_ref, source, expires_at, edited, deleted)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertFts = db.prepare("INSERT INTO wa_message_fts (rowid, text) VALUES (?, ?)");
  const deleteFts = db.prepare("DELETE FROM wa_message_fts WHERE rowid = ?");
  const editText = db.prepare("UPDATE wa_message SET text = ?, edited = 1 WHERE seq = ?");
  const eraseMessage = db.prepare(
    `UPDATE wa_message SET text = NULL, mentions = NULL, quoted = NULL, media_mime = NULL, media_size = NULL,
       media_name = NULL, media_sha256 = NULL, media_ref = NULL, reactions = NULL, expires_at = NULL, edited = 0, deleted = 1
     WHERE seq = ?`,
  );
  const setReactions = db.prepare("UPDATE wa_message SET reactions = ? WHERE seq = ?");
  const expiredRows = db.prepare(
    "SELECT seq, number_id, chat_jid, id, media_sha256 FROM wa_message WHERE expires_at IS NOT NULL AND expires_at <= ? ORDER BY expires_at, seq LIMIT ?",
  );
  const deleteMessage = db.prepare("DELETE FROM wa_message WHERE seq = ?");
  const findReactions = db.prepare("SELECT sender, sender_alt, emoji AS value, at FROM wa_reaction WHERE number_id = ? AND chat_jid = ? AND message_id = ?");
  const deleteReaction = db.prepare("DELETE FROM wa_reaction WHERE number_id = ? AND chat_jid = ? AND message_id = ? AND sender = ?");
  const putReaction = db.prepare("INSERT INTO wa_reaction (number_id, chat_jid, message_id, sender, sender_alt, emoji, at) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const findVotes = db.prepare("SELECT voter AS sender, voter_alt AS sender_alt, choice AS value, at FROM wa_vote WHERE number_id = ? AND chat_jid = ? AND poll_id = ?");
  const deleteVote = db.prepare("DELETE FROM wa_vote WHERE number_id = ? AND chat_jid = ? AND poll_id = ? AND voter = ?");
  const putVote = db.prepare("INSERT INTO wa_vote (number_id, chat_jid, poll_id, voter, voter_alt, choice, at) VALUES (?, ?, ?, ?, ?, ?, ?)");
  const deleteReactionsOf = db.prepare("DELETE FROM wa_reaction WHERE number_id = ? AND chat_jid = ? AND message_id = ?");
  const deleteVotesOf = db.prepare("DELETE FROM wa_vote WHERE number_id = ? AND chat_jid = ? AND poll_id = ?");
  const mediaInUse = db.prepare("SELECT 1 FROM wa_message WHERE media_sha256 = ? LIMIT 1");
  const findMedia = db.prepare(
    `SELECT media_mime AS mime, media_size AS size, media_name AS name, media_sha256 AS sha256, media_ref AS ref FROM wa_message
     WHERE number_id = ? AND chat_jid = ? AND id = ? AND sender = ? AND media_mime IS NOT NULL AND (expires_at IS NULL OR expires_at > ?)`,
  );
  const log = db.prepare("INSERT INTO wa_log (at, number_id, event, detail) VALUES (?, ?, ?, ?)");
  const setGroup = db.prepare(
    `INSERT INTO wa_chat (number_id, chat_jid, kind, title, parent_jid, member_count, we_admin, admins_only, ephemeral_secs)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (number_id, chat_jid) DO UPDATE SET kind = excluded.kind,
       title = COALESCE(excluded.title, title), parent_jid = COALESCE(excluded.parent_jid, parent_jid),
       member_count = COALESCE(excluded.member_count, member_count), we_admin = COALESCE(excluded.we_admin, we_admin),
       admins_only = COALESCE(excluded.admins_only, admins_only),
       ephemeral_secs = COALESCE(excluded.ephemeral_secs, ephemeral_secs)`,
  );
  const chatMediaHashes = db.prepare("SELECT DISTINCT media_sha256 AS sha256 FROM wa_message WHERE number_id = ? AND chat_jid = ? AND media_sha256 IS NOT NULL");
  const holdsContent = db.prepare(
    `SELECT 1 WHERE EXISTS (SELECT 1 FROM wa_message WHERE number_id = ? AND chat_jid = ?)
       OR EXISTS (SELECT 1 FROM wa_reaction WHERE number_id = ? AND chat_jid = ?) OR EXISTS (SELECT 1 FROM wa_vote WHERE number_id = ? AND chat_jid = ?)
       OR EXISTS (SELECT 1 FROM wa_member WHERE number_id = ? AND chat_jid = ?)
       OR EXISTS (SELECT 1 FROM wa_chat WHERE number_id = ? AND chat_jid = ? AND wiped IS NULL)`,
  );
  // Without a message, the file can still have the words of one that expired. Only a chat with this mark never wrote one since.
  const setWiped = db.prepare("UPDATE wa_chat SET wiped = 1 WHERE number_id = ? AND chat_jid = ?");
  const clearWiped = db.prepare("UPDATE wa_chat SET wiped = NULL WHERE number_id = ? AND chat_jid = ? AND wiped IS NOT NULL");
  const eraseChatSearch = db.prepare("DELETE FROM wa_message_fts WHERE rowid IN (SELECT seq FROM wa_message WHERE number_id = ? AND chat_jid = ?)");
  const eraseChatMessages = db.prepare("DELETE FROM wa_message WHERE number_id = ? AND chat_jid = ?");
  const eraseChatReactions = db.prepare("DELETE FROM wa_reaction WHERE number_id = ? AND chat_jid = ?");
  const eraseChatVotes = db.prepare("DELETE FROM wa_vote WHERE number_id = ? AND chat_jid = ?");
  const clearMembers = db.prepare("DELETE FROM wa_member WHERE number_id = ? AND chat_jid = ?");
  const addMember = db.prepare("INSERT OR REPLACE INTO wa_member (number_id, chat_jid, member, role) VALUES (?, ?, ?, ?)");

  const numberMediaHashes = db.prepare("SELECT DISTINCT media_sha256 AS sha256 FROM wa_message WHERE number_id = ? AND media_sha256 IS NOT NULL");
  const eraseNumberSearch = db.prepare("DELETE FROM wa_message_fts WHERE rowid IN (SELECT seq FROM wa_message WHERE number_id = ?)");
  /** Every table with a `number_id` column now, also one that another part of the server added to this database. */
  const numberTables = db.prepare(
    `SELECT t.name FROM sqlite_master t JOIN pragma_table_info(t.name) c WHERE t.type = 'table' AND c.name = 'number_id'`,
  );
  const imports = openImportProgress(db, { now, removed: (numberId) => removedNumbers.has(numberId) });
  const rewriteDue = db.prepare("SELECT 1 FROM wa_rewrite LIMIT 1");
  const setRewriteDue = db.prepare("INSERT OR IGNORE INTO wa_rewrite (due) VALUES (1)");
  const clearRewriteDue = db.prepare("DELETE FROM wa_rewrite");
  const privateEnd = db.prepare("SELECT until FROM wa_private_end WHERE number_id = ? AND address = ?");
  const setPrivateEnd = db.prepare(
    "INSERT INTO wa_private_end (number_id, address, until) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET until = MAX(until, excluded.until)",
  );
  const isRewriteDue = (): boolean => rewriteDue.get() !== undefined;
  /** False from a removal until the file was rewritten after it. */
  let rewritten = !isRewriteDue();
  /** False from a removal until the write-ahead log is empty: it can still hold what the file does not. */
  let logClear = rewritten;
  /** True after this store rewrote the file. */
  let rewrittenOnce = false;

  /** Runs `work` in one transaction. A failure rolls everything back and throws to the caller. */
  function inTransaction<T>(work: () => T): T {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = work();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      try {
        db.exec("ROLLBACK");
      } catch {}
      throw error;
    }
  }

  const discarded = (numberId: string, reason: string, droppedMedia: string[] = []): StoreResult => {
    if (!removedNumbers.has(numberId)) log.run(now(), numberId, "discarded", reason);
    return { outcome: "discarded", droppedMedia };
  };

  function dropIfUnused(sha256: string | null | undefined, into: string[]): void {
    if (sha256 && !mediaInUse.get(sha256) && !into.includes(sha256)) into.push(sha256);
  }

  function dropMessage(seq: number): void {
    deleteFts.run(seq);
    deleteMessage.run(seq);
  }

  /** Removes the messages, search rows, reactions and votes of one chat. Keeps the chat row. Runs in a transaction. */
  function eraseChatContent(numberId: string, chat: string, into: string[]): void {
    const hashes = (chatMediaHashes.all(numberId, chat) as { sha256: string }[]).map((row) => row.sha256);
    eraseChatSearch.run(numberId, chat);
    eraseChatMessages.run(numberId, chat);
    eraseChatReactions.run(numberId, chat);
    eraseChatVotes.run(numberId, chat);
    for (const sha256 of hashes) dropIfUnused(sha256, into);
  }

  /** The same for a chat in Keep private: its text must go from the whole file too. */
  function erasePrivateChat(numberId: string, chat: string, into: string[]): boolean {
    if (!holdsContent.get(numberId, chat, numberId, chat, numberId, chat, numberId, chat, numberId, chat)) return false;
    eraseChatContent(numberId, chat, into);
    clearMembers.run(numberId, chat);
    // FTS5 keeps the words of a deleted row in its index until the parts of the index are merged.
    db.exec("INSERT INTO wa_message_fts (wa_message_fts) VALUES ('optimize')");
    setWiped.run(numberId, chat);
    setRewriteDue.run();
    rewritten = false;
    logClear = false;
    return true;
  }

  /** The end of the last time that an address of the chat was in Keep private, or 0. */
  const openSince = (numberId: string, chat: string): number =>
    Math.max(0, ...addresses.addressesOf(numberId, chat).map((address) => (privateEnd.get(numberId, address) as { until: number } | undefined)?.until ?? 0));

  /** The stored copies of a message by the author that `message` names. */
  function authored(numberId: string, message: WaMessage): Row[] {
    return (findById.all(numberId, message.chat, message.id) as Row[]).filter((row) => hasAuthor(row, message));
  }

  /** The chat was there before the messages that the store has. A copy of one of them, or a call, does not show that. */
  function isBeforeChat(numberId: string, message: WaMessage): boolean {
    const first = (firstAt.get(numberId, message.chat) as { at: number | null }).at;
    return first === null || (message.at < first && message.kind !== "call" && authored(numberId, message).length === 0);
  }

  /** Replaces the reaction counts of a post. Returns true when they changed. */
  function storeReactions(numberId: string, post: WaMessage, counts: ReactionCount[]): boolean {
    const row = authored(numberId, post)[0];
    if (!row || row.deleted === 1) return false;
    const reactions = counts.length > 0 ? JSON.stringify(counts.map(({ emoji, count }) => ({ emoji, count }))) : null;
    if (row.reactions === reactions) return false;
    setReactions.run(reactions, row.seq as number);
    return true;
  }

  /** Two people can use the same message id. The reactions and votes stay while one of the messages does. */
  function eraseOrphanedAddons(numberId: string, chat: string, message: string): void {
    if ((findById.all(numberId, chat, message) as Row[]).some((row) => row.deleted !== 1)) return;
    deleteReactionsOf.run(numberId, chat, message);
    deleteVotesOf.run(numberId, chat, message);
  }

  /** The address under which the store has the chat, after it learned what `person` tells about it. Runs in a transaction. */
  function learnedChat(numberId: string, chat: string, person: Person, at: number, dropped: string[], mixed = false): string {
    const learned = addresses.learn(numberId, chat, person, at, mixed);
    if (learned === undefined) return chatOf(numberId, chat, at);
    if (!learned.isNews) return learned.chat;
    if (learned.move !== undefined) {
      const { from, into } = learned.move;
      const { media, erased } = moveChat(numberId, from, into);
      for (const { seq, id } of erased) {
        deleteFts.run(seq);
        eraseMessage.run(seq);
        eraseOrphanedAddons(numberId, into, id);
      }
      for (const sha256 of media) dropIfUnused(sha256, dropped);
      log.run(now(), numberId, "chats", into === learned.chat ? "joined" : "set_apart");
    }
    // Only the other address was in Keep private until now.
    if (keepPrivate(numberId, learned.chat)) erasePrivateChat(numberId, learned.chat, dropped);
    return learned.chat;
  }

  const reactions = { label: "reaction", find: findReactions, remove: deleteReaction, put: putReaction };
  const votes = { label: "vote", find: findVotes, remove: deleteVote, put: putVote };

  /** Keeps `value` as the newest one of `person` on `message`. */
  function storeAddon(table: typeof reactions, numberId: string, named: string, message: string, person: Person, value: string, at: number): StoreOutcome {
    return inTransaction(() => {
      if (removedNumbers.has(numberId)) return discarded(numberId, "removed").outcome;
      if (isStatusUpdate(named)) return discarded(numberId, "status").outcome;
      // A file that no message uses any more is deleted when the media cache opens.
      const chat = learnedChat(numberId, named, person, at, []);
      const known = chatKind.get(numberId, chat) as { kind: string } | undefined;
      if (known?.kind === "community") return discarded(numberId, "community").outcome;
      if (keepPrivate(numberId, chat) || at < openSince(numberId, chat)) return discarded(numberId, "private").outcome;
      const targets = (findById.all(numberId, chat, message) as Row[]).map(toMessage);
      const gone = (target: StoredMessage) => target.deleted || (target.expiresAt !== null && target.expiresAt <= now());
      if (targets.length > 0 && targets.every(gone)) return discarded(numberId, "gone").outcome;

      type Addon = { sender: string; sender_alt: string | null; value: string; at: number };
      const earlier = (table.find.all(numberId, chat, message) as Addon[]).filter((row) => isSamePerson(row, person));
      if (earlier.some((row) => row.at > at)) return discarded(numberId, "older").outcome;
      if (earlier.some((row) => row.at === at && row.value === value)) return "duplicate";
      // An address that the store has learned stays known, also when this event names only one.
      const otherAddress = earlier.flatMap((row) => [row.sender, row.sender_alt]).find((address) => address !== null && address !== person.sender);
      for (const row of earlier) table.remove.run(numberId, chat, message, row.sender);
      table.put.run(numberId, chat, message, person.sender, person.sender_alt ?? otherAddress ?? null, value, at);
      log.run(now(), numberId, "stored", table.label);
      return "stored";
    });
  }

  /** `by` is the bot that is about to send the message. */
  function storeInTransaction(numberId: string, arrived: WaMessage, source: MessageSource, by?: string): StoreResult {
    if (removedNumbers.has(numberId)) return discarded(numberId, "removed");
    if (isStatusUpdate(arrived.chat)) return discarded(numberId, "status");
    const dropped: string[] = [];
    // An own message has its other addresses beside the chat. A copy of what a bot sent also tells to which address it went.
    const other = arrived.chat_alt ?? (arrived.from_me ? outbox.sentTo(numberId, arrived.id) : undefined);
    const person: Person = arrived.from_me && other !== undefined ? { sender: arrived.chat, sender_alt: other } : arrived;
    const chat = learnedChat(numberId, arrived.chat, person, arrived.at, dropped);
    const message: WaMessage = { ...arrived, chat };
    const known = chatKind.get(numberId, chat) as { kind: string } | undefined;
    if (known?.kind === "community") return discarded(numberId, "community");
    const sentBy = by ?? (message.from_me ? outbox.cameBack(numberId, message.id) : undefined);
    // A chat in Keep private keeps its row and `last_at`. Nothing else of it is written.
    upsertChat.run(numberId, chat, known ? (known.kind as ChatKind) : kindOfJid(chat), message.at);
    if (!known) delivery.chatAdded(numberId, chat, source === "live");
    else if (source === "history" && isBeforeChat(numberId, message)) delivery.chatIsOld(numberId, chat);
    const since = openSince(numberId, chat);
    if (keepPrivate(numberId, chat) || message.at < since) return discarded(numberId, "private", dropped);

    if (message.change === "delete") {
      const rows = authored(numberId, message);
      if (rows.length === 0) {
        // The original never arrived. Keep a stub, so a late copy of it does not bring the text back.
        insertMessage.run(numberId, chat, message.id, message.sender, message.sender_alt ?? null, message.from_me ? 1 : 0, message.at, message.kind, null, null, null, null, null, null, null, null, source, null, 0, 1);
        eraseOrphanedAddons(numberId, chat, message.id);
        log.run(now(), numberId, "deleted", "stub");
        return { outcome: "stored", droppedMedia: dropped };
      }
      let changed = false;
      for (const row of rows) {
        if (row.deleted === 1) continue;
        deleteFts.run(row.seq as number);
        eraseMessage.run(row.seq as number);
        dropIfUnused(row.media_sha256 as string | null, dropped);
        changed = true;
      }
      eraseOrphanedAddons(numberId, chat, message.id);
      if (changed) log.run(now(), numberId, "deleted", "erased");
      return { outcome: changed ? "stored" : "duplicate", droppedMedia: dropped };
    }

    let copies = authored(numberId, message);
    let noticeWasDue = false;
    // The message itself came after its notice. It is a new row, so that it is due like any other message.
    if (message.change === undefined && message.kind !== "unsupported") {
      for (const notice of copies.filter(isNotice)) {
        if (notice.due === 1) noticeWasDue = true;
        deleteMessage.run(notice.seq as number);
      }
      copies = copies.filter((row) => !isNotice(row));
    }
    const existing = copies.find((row) => row.deleted === 1) ?? copies[0];
    if (message.change === "edit") {
      if (existing) {
        // A message that was deleted for everyone stays erased.
        if (existing.deleted === 1) return { outcome: "duplicate", droppedMedia: dropped };
        const text = message.text ?? "";
        if (existing.text === text) return { outcome: "duplicate", droppedMedia: dropped };
        deleteFts.run(existing.seq as number);
        editText.run(text, existing.seq as number);
        if (text) insertFts.run(existing.seq as number, text);
        log.run(now(), numberId, "edited", null);
        return { outcome: "stored", droppedMedia: dropped };
      }
      // The message can be from the time in Keep private, and an edit has all of its words.
      if (since > 0) return discarded(numberId, "private", dropped);
    } else if (existing) {
      // The stored message of a bot learns here that it disappears.
      if (sentBy !== undefined && existing.expires_at === null && existing.deleted !== 1 && message.expires_at !== undefined) setExpiry.run(message.expires_at, existing.seq as number);
      // Also a copy that arrives late, after the message was deleted for everyone: it must not bring the text back.
      return { outcome: "duplicate", droppedMedia: dropped };
    }
    // A message that is already past its time is not kept: the purge job would remove it at once.
    if (message.expires_at !== undefined && message.expires_at <= now()) {
      eraseOrphanedAddons(numberId, chat, message.id);
      return discarded(numberId, "expired", dropped);
    }

    // `edit` of a message that never arrived is stored as the message itself.
    const result = insertMessage.run(
      numberId,
      chat,
      message.id,
      message.sender,
      message.sender_alt ?? null,
      message.from_me ? 1 : 0,
      message.at,
      message.kind,
      message.text ?? null,
      message.quoted ?? null,
      message.mentions && message.mentions.length > 0 ? JSON.stringify(message.mentions) : null,
      message.media?.mime ?? null,
      message.media?.size ?? null,
      message.media?.name ?? null,
      message.media?.sha256 ?? null,
      message.media?.ref ?? null,
      source,
      message.expires_at ?? null,
      message.change === "edit" ? 1 : 0,
      0,
    );
    clearWiped.run(numberId, chat);
    if (message.text) insertFts.run(Number(result.lastInsertRowid), message.text);
    if (sentBy !== undefined) setBy.run(sentBy, Number(result.lastInsertRowid));
    // What a bot sent starts no quiet period. A copy from the history counts too when no bot has got the notice yet.
    else if (source === "live" || noticeWasDue) {
      delivery.messageAdded(numberId, message, Number(result.lastInsertRowid));
      inbox.arrived(numberId, message, Number(result.lastInsertRowid));
    }
    log.run(now(), numberId, "stored", source);
    return { outcome: "stored", droppedMedia: dropped };
  }

  inTransaction(() => {
    // The files are deleted when the media cache opens.
    for (const { numberId, chat, person, at, mixed } of addresses.untold()) learnedChat(numberId, chat, person, at, [], mixed);
  });
  const outbox = openOutbox({
    db,
    now,
    keepPrivate,
    inTransaction,
    store: (numberId, bot, message) => storeInTransaction(numberId, message, "live", bot).outcome === "stored",
    remove: dropMessage,
    removed: (numberId) => removedNumbers.has(numberId),
  });
  const setBy = db.prepare(`UPDATE wa_message SET "by" = ? WHERE seq = ?`);
  const setExpiry = db.prepare("UPDATE wa_message SET expires_at = ? WHERE seq = ?");

  return {
    file,
    mediaDir,
    delivery,
    imports,
    inbox,
    outbox: { ...outbox, sent: (numberId, chat, id) => outbox.sent(numberId, chatOf(numberId, chat), id), messageId: (numberId, chat, seq) => outbox.messageId(numberId, chatOf(numberId, chat), seq) },
    chatOf: (numberId, address) => chatOf(numberId, address),
    chatsOf: addresses.chatsOf,
    store(numberId, message, source) {
      return inTransaction(() => storeInTransaction(numberId, message, source));
    },
    storeMany(numberId, messages, source) {
      if (messages.length > HISTORY_BATCH_MESSAGES) throw new RangeError(`A batch holds at most ${HISTORY_BATCH_MESSAGES} messages.`);
      return inTransaction(() => {
        const dropped: string[] = [];
        let stored = false;
        let duplicate = false;
        for (const message of messages) {
          const result = storeInTransaction(numberId, message, source);
          if (result.outcome === "stored") stored = true;
          else if (result.outcome === "duplicate") duplicate = true;
          for (const sha256 of result.droppedMedia) if (!dropped.includes(sha256)) dropped.push(sha256);
        }
        // A file that a later message in the batch uses again is not dropped.
        const unused = dropped.filter((sha256) => !mediaInUse.get(sha256));
        return { outcome: stored ? "stored" : duplicate ? "duplicate" : "discarded", droppedMedia: unused };
      });
    },
    storeReaction(numberId, reaction) {
      return storeAddon(reactions, numberId, reaction.chat, reaction.message, reaction, reaction.emoji ?? "", reaction.at);
    },
    storeVote(numberId, vote) {
      return storeAddon(votes, numberId, vote.chat, vote.poll, { sender: vote.voter, sender_alt: vote.voter_alt }, JSON.stringify([...vote.options].sort()), vote.at);
    },
    purgeExpired(limit = HISTORY_BATCH_MESSAGES) {
      const wanted = Math.max(1, Math.min(Math.floor(limit), HISTORY_BATCH_MESSAGES));
      return inTransaction(() => {
        const rows = expiredRows.all(now(), wanted) as { seq: number; number_id: string; chat_jid: string; id: string; media_sha256: string | null }[];
        const perNumber = new Map<string, number>();
        for (const row of rows) {
          deleteFts.run(row.seq);
          deleteMessage.run(row.seq);
          eraseOrphanedAddons(row.number_id, row.chat_jid, row.id);
          perNumber.set(row.number_id, (perNumber.get(row.number_id) ?? 0) + 1);
        }
        const dropped: string[] = [];
        for (const row of rows) dropIfUnused(row.media_sha256, dropped);
        for (const [numberId, count] of perNumber) log.run(now(), numberId, "expired", String(count));
        return { removed: rows.length, droppedMedia: dropped, more: rows.length === wanted };
      });
    },
    upsertGroup(numberId, details) {
      return inTransaction(() => {
        const dropped: string[] = [];
        if (removedNumbers.has(numberId) || isStatusUpdate(details.chat)) return { droppedMedia: dropped };
        const before = chatKind.get(numberId, details.chat) as { kind: string } | undefined;
        // A message can arrive before the first group event, so the chat was stored as a plain group.
        if (details.kind === "community" && before?.kind !== "community") {
          eraseChatContent(numberId, details.chat, dropped);
          log.run(now(), numberId, "community", "erased");
        }
        setGroup.run(
          numberId,
          details.chat,
          details.kind,
          details.title ?? null,
          details.parent ?? null,
          details.memberCount ?? null,
          asFlag(details.weAdmin),
          asFlag(details.adminsOnly),
          details.ephemeralSecs ?? null,
        );
        const isPrivate = keepPrivate(numberId, details.chat);
        // A chat in Keep private holds no member, also when this event has no member list.
        if (details.members || isPrivate) clearMembers.run(numberId, details.chat);
        if (details.members && !isPrivate) for (const entry of details.members) addMember.run(numberId, details.chat, entry.member, entry.role);
        log.run(now(), numberId, "group", details.kind);
        return { droppedMedia: dropped };
      });
    },
    storeNewsletter(numberId, { chat, title, weAdmin, post, reactions }) {
      return inTransaction(() => {
        if (removedNumbers.has(numberId)) return discarded(numberId, "removed");
        setGroup.run(numberId, chat, "newsletter", title ?? null, null, null, asFlag(weAdmin), null, null);
        if (!post) return { outcome: "stored", droppedMedia: [] };
        if (post.chat !== chat) return discarded(numberId, "newsletter");
        const result = storeInTransaction(numberId, post, "live");
        if (reactions && result.outcome !== "discarded" && storeReactions(numberId, post, reactions)) return { ...result, outcome: "stored" };
        return result;
      });
    },
    makePrivate(numberId, named) {
      return inTransaction(() => {
        const dropped: string[] = [];
        let erased = false;
        for (const chat of addresses.chatsOf(numberId, named)) {
          if (erasePrivateChat(numberId, chat, dropped)) erased = true;
          delivery.setWaiting(numberId, chat, false);
        }
        if (erased && !removedNumbers.has(numberId)) log.run(now(), numberId, "private", "erased");
        return { droppedMedia: dropped };
      });
    },
    endPrivate(numberId, ended) {
      // WhatsApp gives the time of a message in whole seconds.
      const until = Math.floor(now() / 1000) * 1000;
      inTransaction(() => {
        for (const address of ended) setPrivateEnd.run(numberId, address, until);
      });
    },
    removeNumber(numberId) {
      // Before the deletion, so a running import writes nothing more also when the deletion fails.
      removedNumbers.add(numberId);
      // After a start the file can still hold text that an earlier process deleted and did not rewrite.
      let held = !rewrittenOnce;
      const droppedMedia = inTransaction(() => {
        const hashes = (numberMediaHashes.all(numberId) as { sha256: string }[]).map((row) => row.sha256);
        eraseNumberSearch.run(numberId);
        for (const { name } of numberTables.all() as { name: string }[]) {
          const { changes } = db.prepare(`DELETE FROM "${name.replaceAll('"', '""')}" WHERE number_id = ?`).run(numberId);
          if (name !== "wa_number" && name !== "wa_import" && Number(changes) > 0) held = true;
        }
        // FTS5 keeps the words of a deleted row in its index until the parts of the index are merged.
        db.exec("INSERT INTO wa_message_fts (wa_message_fts) VALUES ('optimize')");
        return hashes.filter((sha256) => !mediaInUse.get(sha256));
      });
      // A link that never ended well has no row but those of the number and its import, and a rewrite blocks the server.
      if (held) rewritten = false;
      return { droppedMedia };
    },
    clearRemovedText() {
      if (!rewritten) {
        // SQLite leaves old copies of rows in the unused part of pages that it split. Only a rewrite of the file drops them.
        db.exec("VACUUM");
        rewritten = true;
        rewrittenOnce = true;
      }
      // SQLite reports a checkpoint that a reader blocks in its answer, not as an error.
      const { busy } = db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get() as { busy: number };
      if (busy !== 0) throw new Error("The write-ahead log is in use.");
      // Not before the log is empty: when the program ends in between, the next start has to do both again.
      clearRewriteDue.run();
      logClear = true;
    },
    hasRemovedText: () => !rewritten || !logClear,
    chat(numberId, named) {
      const chat = chatOf(numberId, named);
      const row = db.prepare("SELECT * FROM wa_chat WHERE number_id = ? AND chat_jid = ?").get(numberId, chat) as Row | undefined;
      if (!row) return undefined;
      return {
        numberId,
        chat,
        kind: String(row.kind) as ChatKind,
        title: row.title === null ? null : String(row.title),
        parent: row.parent_jid === null ? null : String(row.parent_jid),
        lastAt: row.last_at === null ? null : Number(row.last_at),
        ...(row.we_admin === null ? {} : { weAdmin: row.we_admin === 1 }),
        ...(row.ephemeral_secs === null ? {} : { ephemeralSecs: Number(row.ephemeral_secs) }),
      };
    },
    messages(numberId, named) {
      const chat = chatOf(numberId, named);
      // A chat in Keep private returns nothing, and a message past `expires_at` is hidden before the purge job runs.
      if (keepPrivate(numberId, chat)) return [];
      const rows = db
        .prepare("SELECT * FROM wa_message WHERE number_id = ? AND chat_jid = ? AND (expires_at IS NULL OR expires_at > ?) ORDER BY at, seq")
        .all(numberId, chat, now()) as Row[];
      return rows.map(toMessage);
    },
    media({ numberId, chat, id, sender }) {
      if (keepPrivate(numberId, chat)) return undefined;
      const row = findMedia.get(numberId, chatOf(numberId, chat), id, sender, now()) as StoredMedia | undefined;
      return row && { ...row };
    },
    usesMedia(sha256) {
      return mediaInUse.get(sha256) !== undefined;
    },
    search(numberId, query, limit = 20, inChat = () => true) {
      // The phrase is quoted, so a search word cannot act as an FTS operator.
      const phrase = `"${query.replace(/"/g, '""')}"`;
      const wanted = Math.max(1, Math.min(limit, 200));
      const page = db.prepare(
        `SELECT m.* FROM wa_message_fts f JOIN wa_message m ON m.seq = f.rowid
         WHERE wa_message_fts MATCH ? AND m.number_id = ? AND (m.expires_at IS NULL OR m.expires_at > ?)
         ORDER BY m.at DESC, m.seq DESC LIMIT ? OFFSET ?`,
      );
      const found: StoredMessage[] = [];
      // A chat in Keep private is skipped after the query, so read page by page until the limit is full.
      for (let offset = 0; found.length < wanted; offset += wanted) {
        const rows = page.all(phrase, numberId, now(), wanted, offset) as Row[];
        for (const row of rows) {
          if (found.length < wanted && !keepPrivate(numberId, String(row.chat_jid)) && inChat(String(row.chat_jid))) found.push(toMessage(row));
        }
        if (rows.length < wanted) break;
      }
      return found;
    },
    close() {
      db.close();
    },
  };
}
