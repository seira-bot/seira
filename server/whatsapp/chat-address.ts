import type { DatabaseSync } from "node:sqlite";

/**
 * One address for each direct chat. A person has a phone-number address and a LID, and WhatsApp names a direct chat by
 * either one, so messages, edits and deletes of one chat can come under two names.
 *
 * Rules that this file keeps:
 * - The LID names the person, so the chat has the LID as its address as soon as WhatsApp gives it. A chat in which the
 *   other person never wrote can have the phone number until then.
 * - Security: a phone number can go to a new person, who must not get the chat of the old one. An event that names a LID
 *   belongs to the chat of that LID, and it is a sighting of that person with the number. An event that names only the phone
 *   number belongs to the person whose sighting is the nearest to its time.
 * - Only what was seen counts, and never the order in which the events came: the phone sends old messages after new ones.
 * - Messages that came under a phone number before any LID go to the first LID that is seen with the number while they were
 *   not old. When the nearest message of the other person is too far from that sighting, the number can have had another
 *   owner. Then the chat stays apart, with sightings of its own, until a LID is seen near them. The LID keeps the address
 *   that the chat had apart, so Keep private and the chosen chats of a holder still name it.
 * - When two stored chats prove to be one, no message, edit, delete, reaction or vote of either is lost.
 */

/** After this silence the person with a phone number can be somebody else. */
export const WA_NUMBER_MOVES_MS = 30 * 24 * 60 * 60_000;

const PHONE_SERVER = "@s.whatsapp.net";
const APART = ".apart.";

/** A chat that was set apart. Nobody knows who its person is by now, so nothing can be sent there. */
export const isSetApart = (chat: string): boolean => chat.includes(APART) && chat.endsWith(PHONE_SERVER);

export type Person = { sender: string; sender_alt?: string | null };

/** A person has a phone-number address and a LID, and either one can be missing. */
export function isSamePerson(a: Person, b: Person): boolean {
  return [a.sender, a.sender_alt].some((address) => typeof address === "string" && (address === b.sender || address === b.sender_alt));
}

type Row = Record<string, unknown>;

export interface ChatAddresses {
  /** The address that the store uses for this chat, for an event at the time `at`. Without a time: now. */
  chatOf(numberId: string, chat: string, at?: number): string;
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

const DAY_MS = 24 * 60 * 60_000;
export function openChatAddresses(db: DatabaseSync): ChatAddresses {
  // Who was seen with a phone number: the first and the last time of each day, or no time for a chat of several people.
  // `by_lid` says that WhatsApp named the chat by the LID.
  db.exec(`CREATE TABLE IF NOT EXISTS wa_address (
    number_id TEXT NOT NULL,
    address TEXT NOT NULL,
    chat_jid TEXT NOT NULL,
    by_lid INTEGER NOT NULL,
    day INTEGER NOT NULL,
    first_at INTEGER,
    last_at INTEGER,
    PRIMARY KEY (number_id, address, chat_jid, by_lid, day)
  )`);
  db.exec("CREATE INDEX IF NOT EXISTS wa_address_chat ON wa_address (number_id, chat_jid, address)");
  // When WhatsApp names the chat by the LID, the phone number in the event can be an old one that the client remembers. Such
  // a sighting counts while nobody else was seen with the number, and when it is the first one of its person.
  const nearest = db.prepare(
    `WITH first AS MATERIALIZED (
       SELECT chat_jid, MIN(first_at) AS at FROM wa_address WHERE number_id = ?1 AND address = ?2 AND first_at IS NOT NULL GROUP BY chat_jid
     ), person AS MATERIALIZED (
       SELECT chat_jid, at AS own, IFNULL((SELECT MIN(at) FROM first o WHERE o.chat_jid <> f.chat_jid), ${Number.MAX_SAFE_INTEGER}) AS other FROM first f
     ), sighting AS (
       SELECT chat_jid, first_at, CASE WHEN by_lid = 0 OR last_at < other THEN last_at ELSE first_at END AS last_at
       FROM wa_address JOIN person USING (chat_jid)
       WHERE number_id = ?1 AND address = ?2 AND (by_lid = 0 OR first_at < other OR first_at = own)
     )
     SELECT chat_jid AS chat FROM sighting ORDER BY MAX(first_at - ?3, ?3 - last_at, 0), first_at, chat_jid LIMIT 1`,
  );
  const nearChatApart = db.prepare(
    `SELECT chat_jid AS chat FROM wa_address WHERE number_id = ?1 AND address = ?2 AND first_at IS NOT NULL
       AND chat_jid NOT LIKE '%@lid' AND MAX(first_at - ?3, ?3 - last_at) <= ${WA_NUMBER_MOVES_MS} LIMIT 1`,
  );
  const holders = db.prepare("SELECT DISTINCT chat_jid AS chat FROM wa_address WHERE number_id = ? AND address = ?");
  const addresses = db.prepare("SELECT DISTINCT address FROM wa_address WHERE number_id = ? AND chat_jid = ? ORDER BY address");
  const see = db.prepare(
    `INSERT INTO wa_address (number_id, address, chat_jid, by_lid, day, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT DO UPDATE SET first_at = MIN(first_at, excluded.first_at), last_at = MAX(last_at, excluded.last_at)`,
  );
  const forget = db.prepare("DELETE FROM wa_address WHERE number_id = ? AND chat_jid = ?");
  const hasChat = db.prepare("SELECT 1 FROM wa_chat WHERE number_id = ? AND chat_jid = ?");
  // When the other person wrote in a chat. The messages of the number itself do not count.
  const written = db.prepare(
    `SELECT at / ${DAY_MS} AS day, MIN(at) AS first, MAX(at) AS last FROM wa_message
     WHERE number_id = ? AND chat_jid = ? AND from_me = 0 GROUP BY at / ${DAY_MS}`,
  );
  // A chat that a bot began, and in which nobody answered. The words were for the person who had the number then.
  const sentByBot = db.prepare(
    `SELECT at / ${DAY_MS} AS day, MIN(at) AS first, MAX(at) AS last FROM wa_message
     WHERE number_id = ? AND chat_jid = ? AND "by" IS NOT NULL GROUP BY at / ${DAY_MS}`,
  );
  const untold = db.prepare(
    `SELECT DISTINCT m.number_id, m.chat_jid, m.sender, m.sender_alt, m.at FROM wa_chat c
     JOIN wa_message m ON m.number_id = c.number_id AND m.chat_jid = c.chat_jid
     WHERE m.sender_alt IS NOT NULL AND (m.sender = c.chat_jid OR m.sender_alt = c.chat_jid)
       AND NOT EXISTS (SELECT 1 FROM wa_address a WHERE a.number_id = c.number_id AND a.chat_jid = c.chat_jid)
     ORDER BY m.at`,
  );

  type Days = { day: number; first: number; last: number }[];
  function daysOf(numberId: string, chat: string): Days {
    const days = written.all(numberId, chat) as Days;
    if (days.length > 0) return days;
    // A bot has the chat since the other person wrote, or since the bot began the chat. It still has it when the messages are gone.
    // Prepared here, because the delivery state adds this column after the addresses open.
    const row = db.prepare("SELECT owner_at AS at FROM wa_chat WHERE number_id = ? AND chat_jid = ?").get(numberId, chat) as { at: number | null };
    if (row.at !== null) return [{ day: Math.floor(row.at / DAY_MS), first: row.at, last: row.at }];
    return sentByBot.all(numberId, chat) as Days;
  }

  const chatOf = (numberId: string, chat: string, at = Number.MAX_SAFE_INTEGER): string =>
    (nearest.get(numberId, chat, at) as { chat: string } | undefined)?.chat ?? chat;
  const holdersOf = (numberId: string, address: string): string[] => (holders.all(numberId, address) as { chat: string }[]).map(({ chat }) => chat);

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
    chatsOf: (numberId, address) => [...new Set([chatOf(numberId, address), ...holdersOf(numberId, address)])],
    learn(numberId, chat, person, at, mixed = false) {
      const pair = pairOf(chat, person);
      if (!pair) return undefined;
      const { phone, lid } = pair;
      const isNews = !holdersOf(numberId, phone).includes(lid);
      see.run(numberId, phone, lid, chat === lid ? 1 : 0, Math.floor(at / DAY_MS), at, at);
      if (hasChat.get(numberId, phone) === undefined) {
        const near = nearChatApart.get(numberId, phone, at) as { chat: string } | undefined;
        // An old number under a LID that is already known does not show whose chat it is.
        if (!near || (chat === lid && !isNews)) return { chat: lid, isNews };
        forget.run(numberId, near.chat);
        see.run(numberId, near.chat, lid, 0, Math.floor(at / DAY_MS), at, at);
        return { chat: lid, isNews: true, move: { from: near.chat, into: lid } };
      }
      const days = daysOf(numberId, phone);
      const isNear = days.length === 0 || days.some(({ first, last }) => Math.max(first - at, at - last) <= WA_NUMBER_MOVES_MS);
      if (isNear && !mixed) return { chat: lid, isNews: true, move: { from: phone, into: lid } };
      // An address that nobody has, so nothing goes from this chat to another person or back.
      const apart = `${phone.slice(0, -PHONE_SERVER.length)}${APART}${at}${PHONE_SERVER}`;
      if (mixed) see.run(numberId, phone, apart, 0, 0, null, null);
      else for (const { day, first, last } of days) see.run(numberId, phone, apart, 0, day, first, last);
      return { chat: lid, isNews: true, move: { from: phone, into: apart } };
    },
    untold() {
      const told = (untold.all() as Row[]).map((row) => ({
        numberId: String(row.number_id),
        chat: String(row.chat_jid),
        person: { sender: String(row.sender), sender_alt: String(row.sender_alt) },
        at: Number(row.at),
      }));
      const people = new Map<string, Set<string | undefined>>();
      for (const { numberId, chat, person } of told) {
        const key = `${numberId} ${chat}`;
        people.set(key, (people.get(key) ?? new Set()).add(pairOf(chat, person)?.lid));
      }
      // The rows of a chat under a phone number say whose chat it is. They come first, so nobody else gets it.
      const isUnderPhone = ({ chat }: { chat: string }): boolean => chat.endsWith(PHONE_SERVER);
      return [...told.filter(isUnderPhone), ...told.filter((one) => !isUnderPhone(one))].map((one) => ({
        ...one, mixed: isUnderPhone(one) && people.get(`${one.numberId} ${one.chat}`)!.size > 1,
      }));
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
  const setBy = db.prepare('UPDATE wa_message SET "by" = ? WHERE seq = ?');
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
       wiped = CASE WHEN wa_chat.wiped = 1 AND o.wiped = 1 THEN 1 END,
       quiet_until = NULLIF(MAX(COALESCE(wa_chat.quiet_until, 0), COALESCE(o.quiet_until, 0)), 0),
       given_again = NULLIF(MAX(COALESCE(wa_chat.given_again, 0), COALESCE(o.given_again, 0)), 0),
       owner_bot = CASE WHEN COALESCE(o.owner_at, 0) > COALESCE(wa_chat.owner_at, 0) THEN o.owner_bot ELSE wa_chat.owner_bot END,
       owner_at = NULLIF(MAX(COALESCE(wa_chat.owner_at, 0), COALESCE(o.owner_at, 0)), 0)
     FROM (SELECT * FROM wa_chat WHERE number_id = ?1 AND chat_jid = ?2) AS o
     WHERE wa_chat.number_id = ?1 AND wa_chat.chat_jid = ?3`,
  );
  const removeChat = db.prepare("DELETE FROM wa_chat WHERE number_id = ? AND chat_jid = ?");
  // The conversations of the bots, what they sent, and the places in the daily limit. Both chats can have the same row.
  const alongside = ["wa_thread", "wa_sent", "wa_start"].map((table) => ({
    move: db.prepare(`UPDATE OR IGNORE ${table} SET chat_jid = ? WHERE number_id = ? AND chat_jid = ?`),
    clear: db.prepare(`DELETE FROM ${table} WHERE number_id = ? AND chat_jid = ?`),
  }));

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
      // The copy without the bot would look like what the person typed, and nobody could unsend it.
      const sent = copies.find((copy) => copy.by !== null);
      if (sent !== undefined && sent !== kept) setBy.run(sent.by as string, kept.seq as number);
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
    for (const { move: moveRows, clear } of alongside) {
      moveRows.run(into, numberId, from);
      clear.run(numberId, from);
    }
    return { media, erased };
  };
}
