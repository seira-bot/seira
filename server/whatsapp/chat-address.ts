import type { DatabaseSync } from "node:sqlite";

/**
 * One address for each direct chat. A person has a phone-number address and a LID, and WhatsApp names a direct chat by
 * either one, so messages, edits and deletes of one chat can come under two names.
 *
 * Rules that this file keeps:
 * - Two addresses are one chat only when WhatsApp gave them as the two addresses of the other person of that chat. A chat in
 *   which the other person never wrote has one known address.
 * - A chat keeps the address that it was stored under first. Two chats that prove to be one go into the one with the phone
 *   number, and no message, edit, delete, reaction or vote of either is lost.
 * - An address that already has a partner does not get another one: a phone number can go to a new person, who must not get
 *   the chat of the old one.
 */

export type Person = { sender: string; sender_alt?: string | null };

/** A person has a phone-number address and a LID, and either one can be missing. */
export function isSamePerson(a: Person, b: Person): boolean {
  return [a.sender, a.sender_alt].some((address) => typeof address === "string" && (address === b.sender || address === b.sender_alt));
}

type Row = Record<string, unknown>;

export interface ChatAddresses {
  /** The address that the store uses for this chat. */
  chatOf(numberId: string, chat: string): string;
  /** Every known address of this chat. */
  addressesOf(numberId: string, chat: string): string[];
  /**
   * Learns the two addresses of a direct chat from a person who wrote in it. Undefined when that tells nothing new.
   * `from` is a second chat that is stored: the caller moves it into `chat`.
   */
  learn(numberId: string, chat: string, person: Person): { chat: string; from?: string } | undefined;
  /** What earlier messages say about chats that have one known address. */
  untold(): { numberId: string; chat: string; person: Person }[];
}

export function openChatAddresses(db: DatabaseSync): ChatAddresses {
  db.exec(`CREATE TABLE IF NOT EXISTS wa_address (
    number_id TEXT NOT NULL,
    address TEXT NOT NULL,
    chat_jid TEXT NOT NULL,
    PRIMARY KEY (number_id, address)
  )`);
  const chatOf = db.prepare("SELECT chat_jid FROM wa_address WHERE number_id = ? AND address = ?");
  const addresses = db.prepare("SELECT address FROM wa_address WHERE number_id = ? AND chat_jid = ? ORDER BY address");
  const add = db.prepare("INSERT INTO wa_address (number_id, address, chat_jid) VALUES (?, ?, ?)");
  const hasChat = db.prepare("SELECT 1 FROM wa_chat WHERE number_id = ? AND chat_jid = ?");
  const untold = db.prepare(
    `SELECT DISTINCT m.number_id, m.chat_jid, m.sender, m.sender_alt FROM wa_chat c
     JOIN wa_message m ON m.number_id = c.number_id AND m.chat_jid = c.chat_jid
     WHERE c.kind = 'direct' AND m.sender_alt IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM wa_address a WHERE a.number_id = c.number_id AND a.address = c.chat_jid)`,
  );

  const known = (numberId: string, address: string): string | undefined =>
    (chatOf.get(numberId, address) as { chat_jid: string } | undefined)?.chat_jid;

  return {
    chatOf: (numberId, chat) => known(numberId, chat) ?? chat,
    addressesOf(numberId, chat) {
      const found = (addresses.all(numberId, known(numberId, chat) ?? chat) as { address: string }[]).map(({ address }) => address);
      return found.length > 0 ? found : [chat];
    },
    learn(numberId, chat, { sender, sender_alt }) {
      const both = [sender, sender_alt];
      const phone = both.find((address) => address?.endsWith("@s.whatsapp.net"));
      const lid = both.find((address) => address?.endsWith("@lid"));
      if (!phone || !lid || (chat !== phone && chat !== lid)) return undefined;
      if (known(numberId, phone) !== undefined || known(numberId, lid) !== undefined) return undefined;
      const stored = [phone, lid].filter((address) => hasChat.get(numberId, address) !== undefined);
      const kept = stored[0] ?? chat;
      add.run(numberId, phone, kept);
      add.run(numberId, lid, kept);
      return { chat: kept, ...(stored[1] === undefined ? {} : { from: stored[1] }) };
    },
    untold: () =>
      (untold.all() as Row[]).map((row) => ({
        numberId: String(row.number_id),
        chat: String(row.chat_jid),
        person: { sender: String(row.sender), sender_alt: String(row.sender_alt) },
      })),
  };
}

/** What a move of a chat leaves to the store. */
export type ChatMove = {
  /** The files that the removed copies used. Another message can still use them. */
  media: string[];
  /** The copies that stayed of messages that were deleted for everyone. The caller erases them. */
  erased: { seq: number; id: string }[];
};

/**
 * Moves the direct chat `from` into the chat `into` of the same person. When both have the same message, the first copy
 * stays, with the last edit. If one copy was deleted for everyone, the message is. The caller has a transaction.
 */
export function openChatMove(db: DatabaseSync): (numberId: string, from: string, into: string) => ChatMove {
  const rowsOf = db.prepare("SELECT * FROM wa_message WHERE number_id = ? AND chat_jid = ? ORDER BY seq");
  const copiesOf = db.prepare("SELECT * FROM wa_message WHERE number_id = ? AND chat_jid = ? AND id = ? AND from_me = ?");
  const move = db.prepare("UPDATE wa_message SET chat_jid = ? WHERE seq = ?");
  const remove = db.prepare("DELETE FROM wa_message WHERE seq = ?");
  const removeText = db.prepare("DELETE FROM wa_message_fts WHERE rowid = ?");
  const addText = db.prepare("INSERT INTO wa_message_fts (rowid, text) VALUES (?, ?)");
  const edit = db.prepare("UPDATE wa_message SET text = ?, edited = 1 WHERE seq = ?");
  const setDue = db.prepare("UPDATE wa_message SET due = ? WHERE seq = ?");
  const addons = [["wa_reaction", "message_id", "sender"], ["wa_vote", "poll_id", "voter"]].map(([table, message, person]) => ({
    of: db.prepare(`SELECT ${person} AS sender, ${person}_alt AS sender_alt, at, rowid FROM ${table} WHERE number_id = ? AND chat_jid = ? AND ${message} = ?`),
    all: db.prepare(`SELECT rowid, ${message} AS message, ${person} AS sender, ${person}_alt AS sender_alt, at FROM ${table} WHERE number_id = ? AND chat_jid = ?`),
    move: db.prepare(`UPDATE ${table} SET chat_jid = ? WHERE rowid = ?`),
    remove: db.prepare(`DELETE FROM ${table} WHERE rowid = ?`),
  }));
  const joinChat = db.prepare(
    `UPDATE wa_chat SET
       title = COALESCE(wa_chat.title, o.title),
       ephemeral_secs = COALESCE(wa_chat.ephemeral_secs, o.ephemeral_secs),
       last_at = NULLIF(MAX(COALESCE(wa_chat.last_at, 0), COALESCE(o.last_at, 0)), 0),
       is_new = MIN(COALESCE(wa_chat.is_new, 0), COALESCE(o.is_new, 0)),
       waiting = MAX(COALESCE(wa_chat.waiting, 0), COALESCE(o.waiting, 0)),
       quiet_until = NULLIF(MAX(COALESCE(wa_chat.quiet_until, 0), COALESCE(o.quiet_until, 0)), 0),
       owner_bot = CASE WHEN COALESCE(o.owner_at, 0) > COALESCE(wa_chat.owner_at, 0) THEN o.owner_bot ELSE wa_chat.owner_bot END,
       owner_at = NULLIF(MAX(COALESCE(wa_chat.owner_at, 0), COALESCE(o.owner_at, 0)), 0)
     FROM (SELECT * FROM wa_chat WHERE number_id = ?1 AND chat_jid = ?2) AS o
     WHERE wa_chat.number_id = ?1 AND wa_chat.chat_jid = ?3`,
  );
  const removeChat = db.prepare("DELETE FROM wa_chat WHERE number_id = ? AND chat_jid = ?");
  const moveThreads = db.prepare("UPDATE OR IGNORE wa_thread SET chat_jid = ? WHERE number_id = ? AND chat_jid = ?");
  const removeThreads = db.prepare("DELETE FROM wa_thread WHERE number_id = ? AND chat_jid = ?");

  // Also one that an edit gave a text: the message itself has more, such as its file.
  const isNotice = (row: Row): boolean => row.kind === "unsupported";

  return (numberId, from, into) => {
    const media: string[] = [];
    const erased: ChatMove["erased"] = [];
    for (const row of rowsOf.all(numberId, from) as Row[]) {
      const id = String(row.id);
      const others = copiesOf.all(numberId, into, id, row.from_me as number) as Row[];
      const copies = [...others, row].sort((a, b) => Number(a.seq) - Number(b.seq));
      const kept = copies.find((copy) => !isNotice(copy)) ?? copies[0]!;
      const last = copies.findLast((copy) => copy.edited === 1);
      if (copies.some((copy) => copy.deleted === 1)) {
        erased.push({ seq: Number(kept.seq), id });
        if (typeof kept.media_sha256 === "string") media.push(kept.media_sha256);
      } else if (last !== undefined && last !== kept) {
        removeText.run(kept.seq as number);
        edit.run(last.text as string | null, kept.seq as number);
        if (last.text) addText.run(kept.seq as number, last.text as string);
      }
      for (const copy of copies) {
        if (copy === kept) continue;
        // A bot got this copy already. An edit or a notice that was stored alone never went to one.
        if (copy.due !== 1 && copy.edited !== 1 && isNotice(copy) === isNotice(kept)) setDue.run(null, kept.seq as number);
        // An old message was never due. A bot still has to get it when it did not get this copy.
        else if (copy.due === 1 && kept.source === "history") setDue.run(1, kept.seq as number);
        if (typeof copy.media_sha256 === "string") media.push(copy.media_sha256);
        removeText.run(copy.seq as number);
        remove.run(copy.seq as number);
      }
      move.run(into, kept.seq as number);
    }
    for (const table of addons) {
      type Addon = Person & { rowid: number; message: string; at: number };
      for (const addon of table.all.all(numberId, from) as Addon[]) {
        const same = (table.of.all(numberId, into, addon.message) as Addon[]).filter((other) => isSamePerson(other, addon));
        if (same.some((other) => other.at >= addon.at)) {
          table.remove.run(addon.rowid);
          continue;
        }
        for (const other of same) table.remove.run(other.rowid);
        table.move.run(into, addon.rowid);
      }
    }
    joinChat.run(numberId, from, into);
    removeChat.run(numberId, from);
    moveThreads.run(into, numberId, from);
    removeThreads.run(numberId, from);
    return { media, erased };
  };
}
