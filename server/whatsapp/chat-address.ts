import type { DatabaseSync } from "node:sqlite";

/**
 * One address for each direct chat. A person has a phone-number address and a LID, and WhatsApp names a direct chat by
 * either one, so messages, edits and deletes of one chat can come under two names.
 *
 * Rules that this file keeps:
 * - The LID names the person, so the chat has the LID as its address as soon as WhatsApp gives it. A chat in which the
 *   other person never wrote can have the phone number until then.
 * - Security: a phone number can go to a new person, who must not get the chat of the old one. An event that names a LID
 *   belongs to the chat of that LID. One that names only the phone number belongs to the person who has the number: the last
 *   one that came with it, or for an old message the one who had it then.
 * - A chat under a phone number whose LID was never told goes to the first LID that comes with the number, unless the
 *   other person was silent for so long that the number can have a new owner. Then it stays apart.
 * - When two stored chats prove to be one, no message, edit, delete, reaction or vote of either is lost.
 */

/** After this silence the person with a phone number can be somebody else. */
export const WA_NUMBER_MOVES_MS = 30 * 24 * 60 * 60_000;

const PHONE_SERVER = "@s.whatsapp.net";

export type Person = { sender: string; sender_alt?: string | null };

/** A person has a phone-number address and a LID, and either one can be missing. */
export function isSamePerson(a: Person, b: Person): boolean {
  return [a.sender, a.sender_alt].some((address) => typeof address === "string" && (address === b.sender || address === b.sender_alt));
}

type Row = Record<string, unknown>;

export interface ChatAddresses {
  /** The address that the store uses for this chat. `oldAt` is the time of an old message, whose phone number can have moved since. */
  chatOf(numberId: string, chat: string, oldAt?: number): string;
  /** Every address that this chat has or had. */
  addressesOf(numberId: string, chat: string): string[];
  /** The stored addresses of every chat that has or had this address. */
  chatsOf(numberId: string, address: string): string[];
  /**
   * Learns the two addresses of a direct chat from a person who wrote in it at the time `at`. Undefined when `person` does
   * not tell them. `move` is a stored chat that gets another address: the caller moves it. `mixed` says that the chat under
   * the phone number holds more than one person, so nobody gets it.
   */
  learn(numberId: string, chat: string, person: Person, at: number, mixed?: boolean): { chat: string; isNews: boolean; move?: { from: string; into: string } } | undefined;
  /** What earlier messages say about chats whose addresses were not learned, in the order in which to learn it. */
  untold(): { numberId: string; chat: string; person: Person; at: number; mixed: boolean }[];
}

export function openChatAddresses(db: DatabaseSync): ChatAddresses {
  // Who had a phone number, and since when. Somebody who gets a number back has a row for each time.
  db.exec(`CREATE TABLE IF NOT EXISTS wa_address (
    number_id TEXT NOT NULL,
    address TEXT NOT NULL,
    chat_jid TEXT NOT NULL,
    since INTEGER NOT NULL,
    PRIMARY KEY (number_id, address, chat_jid, since)
  )`);
  const holders = db.prepare("SELECT chat_jid AS chat, since FROM wa_address WHERE number_id = ? AND address = ? ORDER BY since DESC, rowid DESC");
  const addresses = db.prepare("SELECT DISTINCT address FROM wa_address WHERE number_id = ? AND chat_jid = ? ORDER BY address");
  const hold = db.prepare("INSERT OR IGNORE INTO wa_address (number_id, address, chat_jid, since) VALUES (?, ?, ?, ?)");
  const holdLonger = db.prepare("UPDATE wa_address SET since = ? WHERE number_id = ? AND address = ? AND chat_jid = ? AND since = ?");
  const hasChat = db.prepare("SELECT 1 FROM wa_chat WHERE number_id = ? AND chat_jid = ?");
  // How far the nearest sign of the other person is from a time. A bot takes a chat only after that person wrote, and it
  // still has the chat when the messages are gone. The messages of the number itself do not count. The delivery state adds
  // `owner_at` after this function, so this waits for the first use.
  let silence: ReturnType<typeof prepareSilence> | undefined;
  const prepareSilence = () => db.prepare(
    `SELECT MIN(ABS(at - ?3)) AS ms FROM (
       SELECT at FROM wa_message WHERE number_id = ?1 AND chat_jid = ?2 AND from_me = 0
       UNION ALL SELECT owner_at FROM wa_chat WHERE number_id = ?1 AND chat_jid = ?2 AND owner_at IS NOT NULL
     )`,
  );
  const untold = db.prepare(
    `SELECT m.number_id, m.chat_jid, m.sender, m.sender_alt, MIN(m.at) AS at FROM wa_chat c
     JOIN wa_message m ON m.number_id = c.number_id AND m.chat_jid = c.chat_jid
     WHERE m.sender_alt IS NOT NULL AND (m.sender = c.chat_jid OR m.sender_alt = c.chat_jid)
       AND NOT EXISTS (SELECT 1 FROM wa_address a WHERE a.number_id = c.number_id AND a.chat_jid = c.chat_jid)
     GROUP BY m.number_id, m.chat_jid, m.sender, m.sender_alt ORDER BY at`,
  );

  type Holder = { chat: string; since: number };
  const holdersOf = (numberId: string, address: string): Holder[] =>
    address.endsWith(PHONE_SERVER) ? (holders.all(numberId, address) as Holder[]) : [];

  function chatOf(numberId: string, chat: string, oldAt = Number.POSITIVE_INFINITY): string {
    const all = holdersOf(numberId, chat);
    return (all.find(({ since }) => since <= oldAt) ?? all.at(-1))?.chat ?? chat;
  }

  function pairOf(chat: string, { sender, sender_alt }: Person): { phone: string; lid: string } | undefined {
    const both = [sender, sender_alt];
    const phone = both.find((address) => address?.endsWith(PHONE_SERVER));
    const lid = both.find((address) => address?.endsWith("@lid"));
    // The two addresses of the number itself, in one of its own messages, say nothing about the chat.
    return phone && lid && (chat === phone || chat === lid) ? { phone, lid } : undefined;
  }

  return {
    chatOf,
    addressesOf(numberId, named) {
      const chat = chatOf(numberId, named);
      return [chat, ...(addresses.all(numberId, chat) as { address: string }[]).map(({ address }) => address)];
    },
    chatsOf: (numberId, address) => [...new Set([chatOf(numberId, address), ...holdersOf(numberId, address).map(({ chat }) => chat)])],
    learn(numberId, chat, person, at, mixed = false) {
      const pair = pairOf(chat, person);
      if (!pair) return undefined;
      const { phone, lid } = pair;
      const [current, before] = holdersOf(numberId, phone);
      if (current?.chat === lid) {
        // An older message shows that the person had the number earlier.
        if (before && at < current.since && at > before.since) holdLonger.run(at, numberId, phone, lid, current.since);
        return { chat: lid, isNews: false };
      }
      const had = holdersOf(numberId, phone).some((holder) => holder.chat === lid);
      // Somebody who lost the number has it again only when WhatsApp names the chat by it.
      const isBack = had && current !== undefined && chat === phone && at > current.since;
      if (had && !isBack) return { chat: lid, isNews: false };
      hold.run(numberId, phone, lid, at);
      if (current) return { chat: lid, isNews: true };
      if (hasChat.get(numberId, phone) === undefined) return { chat: lid, isNews: true };
      const { ms } = (silence ??= prepareSilence()).get(numberId, phone, at) as { ms: number | null };
      if (!mixed && (ms ?? 0) <= WA_NUMBER_MOVES_MS) return { chat: lid, isNews: true, move: { from: phone, into: lid } };
      // An address that nobody has, so nothing goes from this chat to the new person or back.
      const apart = `${phone.slice(0, -PHONE_SERVER.length)}.before.${at}${PHONE_SERVER}`;
      hold.run(numberId, phone, apart, 0);
      return { chat: lid, isNews: true, move: { from: phone, into: apart } };
    },
    untold() {
      const told = (untold.all() as Row[]).map((row) => ({
        numberId: String(row.number_id),
        chat: String(row.chat_jid),
        person: { sender: String(row.sender), sender_alt: String(row.sender_alt) },
        at: Number(row.at),
      }));
      // The rows of a chat under a phone number say whose chat it is. They come first, so nobody else gets it.
      const isUnderPhone = ({ chat }: { chat: string }): boolean => chat.endsWith(PHONE_SERVER);
      return [...told.filter(isUnderPhone), ...told.filter((one) => !isUnderPhone(one))].map((one) => {
        const lid = pairOf(one.chat, one.person)?.lid;
        const isOther = (other: typeof one) => other.numberId === one.numberId && other.chat === one.chat && pairOf(other.chat, other.person)?.lid !== lid;
        return { ...one, mixed: isUnderPhone(one) && told.some(isOther) };
      });
    },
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
 * stays, with the last edit and the earliest end. If one copy was deleted for everyone, the message is. The caller has a
 * transaction.
 */
export function openChatMove(db: DatabaseSync): (numberId: string, from: string, into: string) => ChatMove {
  const rowsOf = db.prepare("SELECT * FROM wa_message WHERE number_id = ? AND chat_jid = ? ORDER BY seq");
  const copiesOf = db.prepare("SELECT * FROM wa_message WHERE number_id = ? AND chat_jid = ? AND id = ? AND from_me = ?");
  const move = db.prepare("UPDATE wa_message SET chat_jid = ? WHERE seq = ?");
  const remove = db.prepare("DELETE FROM wa_message WHERE seq = ?");
  const removeText = db.prepare("DELETE FROM wa_message_fts WHERE rowid = ?");
  const addText = db.prepare("INSERT INTO wa_message_fts (rowid, text) VALUES (?, ?)");
  const edit = db.prepare("UPDATE wa_message SET text = ?, edited = 1 WHERE seq = ?");
  const setEnd = db.prepare("UPDATE wa_message SET expires_at = ? WHERE seq = ?");
  const setDue = db.prepare("UPDATE wa_message SET due = ? WHERE seq = ?");
  const addons = [["wa_reaction", "message_id", "sender"], ["wa_vote", "poll_id", "voter"]].map(([table, message, person]) => ({
    of: db.prepare(`SELECT ${person} AS sender, ${person}_alt AS sender_alt, at, rowid FROM ${table} WHERE number_id = ? AND chat_jid = ? AND ${message} = ?`),
    all: db.prepare(`SELECT rowid, ${message} AS message, ${person} AS sender, ${person}_alt AS sender_alt, at FROM ${table} WHERE number_id = ? AND chat_jid = ?`),
    move: db.prepare(`UPDATE ${table} SET chat_jid = ? WHERE rowid = ?`),
    remove: db.prepare(`DELETE FROM ${table} WHERE rowid = ?`),
  }));
  const hasChat = db.prepare("SELECT 1 FROM wa_chat WHERE number_id = ? AND chat_jid = ?");
  const renameChat = db.prepare("UPDATE wa_chat SET chat_jid = ? WHERE number_id = ? AND chat_jid = ?");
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
      // An edit that was stored alone has less than the message itself.
      const kept = copies.find((copy) => !isNotice(copy) && copy.edited !== 1) ?? copies.find((copy) => !isNotice(copy)) ?? copies[0]!;
      const last = copies.findLast((copy) => copy.edited === 1);
      if (copies.some((copy) => copy.deleted === 1)) {
        erased.push({ seq: Number(kept.seq), id });
        if (typeof kept.media_sha256 === "string") media.push(kept.media_sha256);
      } else if (last !== undefined && last !== kept) {
        removeText.run(kept.seq as number);
        edit.run(last.text as string | null, kept.seq as number);
        if (last.text) addText.run(kept.seq as number, last.text as string);
      }
      const ends = copies.flatMap((copy) => (typeof copy.expires_at === "number" ? [copy.expires_at] : []));
      if (ends.length > 0) setEnd.run(Math.min(...ends), kept.seq as number);
      for (const copy of copies) {
        if (copy === kept) continue;
        // A bot got this copy already. An edit or a notice that was stored alone never went to one.
        if (copy.due !== 1 && copy.edited !== 1 && isNotice(copy) === isNotice(kept)) setDue.run(null, kept.seq as number);
        // An old message, and an edit that was stored alone, were never due. A bot still has to get the message.
        else if (copy.due === 1 && (kept.source === "history" || kept.edited === 1)) setDue.run(1, kept.seq as number);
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
    if (hasChat.get(numberId, into) === undefined) renameChat.run(into, numberId, from);
    else {
      joinChat.run(numberId, from, into);
      removeChat.run(numberId, from);
    }
    moveThreads.run(into, numberId, from);
    removeThreads.run(numberId, from);
    return { media, erased };
  };
}
