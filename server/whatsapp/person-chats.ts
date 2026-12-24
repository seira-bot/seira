import type { DatabaseSync } from "node:sqlite";

import type { WaMessage } from "../../shared/whatsapp-wire.ts";
import type { DeliveryState } from "./delivery-state.ts";

/**
 * Keeps one chat for each person of a direct chat. WhatsApp names a person by a phone-number address or by a LID, and
 * the messages of one person can come under either one.
 *
 * Rules that this file keeps:
 * - As soon as a message says that two addresses are one person, their chats become one chat, in the transaction that
 *   stores the message. What limits a bot wins: the longer quiet period, the wait for the person, and the older age.
 * - Every address of a person leads to that chat, so the quiet period, the owner and Keep private count for all of them.
 * - The chat goes to the LID as soon as WhatsApp uses it for the chat, because WhatsApp moves people there and not back.
 * - Nothing here waits for a copy of a sent message: WhatsApp gives none to the device that sent it.
 * - It holds addresses only.
 */

const TABLE = `
  CREATE TABLE wa_address (
    number_id TEXT NOT NULL,
    address TEXT NOT NULL,
    chat_jid TEXT NOT NULL,
    PRIMARY KEY (number_id, address)
  );
  CREATE INDEX wa_address_chat ON wa_address (number_id, chat_jid);
`;

/** The tables whose rows go along when a chat moves. A row that the other chat has too is dropped. */
const MOVED = ["wa_reaction", "wa_vote", "wa_thread", "wa_start", "wa_sent", "wa_address"];

const isLid = (address: string): boolean => address.endsWith("@lid");
const isPerson = (address: string): boolean => isLid(address) || address.endsWith("@s.whatsapp.net");

export interface PersonChats {
  /** The chat of an address. An address that is not known, and a group, is its own chat. */
  home(numberId: string, address: string): string;
  /** Every known address of the person of this chat, the chat itself included. */
  addresses(numberId: string, chat: string): string[];
  /** The chats that opening this file put together from what was stored before. */
  readonly learnedNow: readonly { numberId: string; chat: string }[];
  /**
   * The chat that a message belongs to, after chats of the same person were joined. `sentTo` is the chat that a bot
   * sent this message to. `learned` tells that an address or another chat of the person was not known here before. Runs in the transaction of the message.
   */
  place(numberId: string, message: WaMessage, sentTo?: string): { chat: string; learned: boolean };
}

type Deps = {
  db: DatabaseSync;
  inTransaction: <T>(work: () => T) => T;
  /** Removes one message with its search row. */
  remove(seq: number): void;
};

/** Open it after every other table exists. */
export function openPersonChats({ db, inTransaction, remove }: Deps): PersonChats {
  const isFirst = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'wa_address'").get() === undefined;
  if (isFirst) db.exec(TABLE);

  const homeOf = db.prepare("SELECT chat_jid FROM wa_address WHERE number_id = ? AND address = ?");
  const addressesOf = db.prepare("SELECT address FROM wa_address WHERE number_id = ? AND chat_jid = ?");
  const setHome = db.prepare("INSERT INTO wa_address (number_id, address, chat_jid) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET chat_jid = excluded.chat_jid WHERE chat_jid <> excluded.chat_jid");
  const hasChat = db.prepare("SELECT 1 FROM wa_chat WHERE number_id = ? AND chat_jid = ?");
  const renameChat = db.prepare("UPDATE wa_chat SET chat_jid = ? WHERE number_id = ? AND chat_jid = ?");
  const joinChat = db.prepare(
    `UPDATE wa_chat SET (last_at, ephemeral_secs, is_new, quiet_until, waiting, given_again, owner_bot, owner_at) = (
       SELECT NULLIF(MAX(COALESCE(wa_chat.last_at, 0), COALESCE(o.last_at, 0)), 0), COALESCE(wa_chat.ephemeral_secs, o.ephemeral_secs),
         MIN(COALESCE(wa_chat.is_new, 0), COALESCE(o.is_new, 0)),
         NULLIF(MAX(COALESCE(wa_chat.quiet_until, 0), COALESCE(o.quiet_until, 0)), 0),
         MAX(COALESCE(wa_chat.waiting, 0), COALESCE(o.waiting, 0)),
         NULLIF(MAX(COALESCE(wa_chat.given_again, 0), COALESCE(o.given_again, 0)), 0),
         CASE WHEN COALESCE(o.owner_at, -1) > COALESCE(wa_chat.owner_at, -1) THEN o.owner_bot ELSE wa_chat.owner_bot END,
         NULLIF(MAX(COALESCE(wa_chat.owner_at, -1), COALESCE(o.owner_at, -1)), -1)
       FROM wa_chat o WHERE o.number_id = ?1 AND o.chat_jid = ?3)
     WHERE number_id = ?1 AND chat_jid = ?2`,
  );
  const dropChat = db.prepare("DELETE FROM wa_chat WHERE number_id = ? AND chat_jid = ?");
  const moveMessages = db.prepare("UPDATE OR IGNORE wa_message SET chat_jid = ? WHERE number_id = ? AND chat_jid = ?");
  const leftMessages = db.prepare("SELECT seq FROM wa_message WHERE number_id = ? AND chat_jid = ?");
  const moves = MOVED.map((table) => ({
    move: db.prepare(`UPDATE OR IGNORE ${table} SET chat_jid = ? WHERE number_id = ? AND chat_jid = ?`),
    clear: db.prepare(`DELETE FROM ${table} WHERE number_id = ? AND chat_jid = ?`),
  }));

  function join(numberId: string, from: string, into: string): void {
    if (hasChat.get(numberId, into)) {
      if (hasChat.get(numberId, from)) joinChat.run(numberId, into, from);
      dropChat.run(numberId, from);
    } else renameChat.run(into, numberId, from);
    moveMessages.run(into, numberId, from);
    for (const { seq } of leftMessages.all(numberId, from) as { seq: number }[]) remove(seq);
    for (const { move, clear } of moves) {
      move.run(into, numberId, from);
      clear.run(numberId, from);
    }
  }

  /** Makes one chat of the chats of these addresses, which are all one person. `named` is the address in use now. */
  function together(numberId: string, named: string, others: readonly string[]): { chat: string; learned: boolean } {
    const known = [...new Set([named, ...others].flatMap((address) => {
      const row = homeOf.get(numberId, address) as { chat_jid: string } | undefined;
      return row ? [row.chat_jid] : hasChat.get(numberId, address) ? [address] : [];
    }))];
    const chat = isLid(named) || known.length === 0 ? named : known.find(isLid) ?? (known.includes(named) ? named : known[0]!);
    const old = known.filter((one) => one !== chat);
    for (const one of old) join(numberId, one, chat);
    let learned = false;
    for (const address of [chat, named, ...others]) if (setHome.run(numberId, address, chat).changes > 0) learned = true;
    return { chat, learned };
  }

  const learnedNow: { numberId: string; chat: string }[] = [];
  if (isFirst) {
    inTransaction(() => {
      const rows = db.prepare(
        `SELECT DISTINCT m.number_id, m.chat_jid, m.sender, m.sender_alt FROM wa_message m JOIN wa_chat c ON c.number_id = m.number_id AND c.chat_jid = m.chat_jid
         WHERE c.kind = 'direct' AND m.from_me = 0`,
      ).all() as { number_id: string; chat_jid: string; sender: string; sender_alt: string | null }[];
      for (const row of rows) {
        if (!isPerson(row.chat_jid)) continue;
        const { chat, learned } = together(row.number_id, row.chat_jid, [row.sender, row.sender_alt].filter((address): address is string => address !== null && isPerson(address)));
        if (learned) learnedNow.push({ numberId: row.number_id, chat });
      }
    });
  }

  const home = (numberId: string, address: string): string => (homeOf.get(numberId, address) as { chat_jid: string } | undefined)?.chat_jid ?? address;
  return {
    home,
    learnedNow,
    addresses: (numberId, chat) => [...new Set([chat, ...(addressesOf.all(numberId, home(numberId, chat)) as { address: string }[]).map((row) => row.address)])],
    place(numberId, message, sentTo) {
      if (!isPerson(message.chat)) return { chat: message.chat, learned: false };
      const others = message.from_me ? [sentTo] : [message.sender, message.sender_alt];
      return together(numberId, message.chat, others.filter((address): address is string => address !== undefined && isPerson(address)));
    },
  };
}

/** The state of each chat, by any address of its person. */
export function deliveryAtHome(delivery: DeliveryState, { home, addresses }: Pick<PersonChats, "home" | "addresses">): DeliveryState {
  return {
    ...delivery,
    due: (numberId, chat) => delivery.due(numberId, home(numberId, chat)),
    settle: (numberId, chat, upTo) => delivery.settle(numberId, home(numberId, chat), upTo),
    chat(numberId, chat) {
      const state = delivery.chat(numberId, home(numberId, chat));
      return { ...state, otherAddresses: [...new Set([...state.otherAddresses, ...addresses(numberId, chat).filter((address) => address !== chat)])] };
    },
    context: (numberId, chat, ...rest) => delivery.context(numberId, home(numberId, chat), ...rest),
    setOwner: (numberId, chat, ...rest) => delivery.setOwner(numberId, home(numberId, chat), ...rest),
    setWaiting: (numberId, chat, waiting) => delivery.setWaiting(numberId, home(numberId, chat), waiting),
    endQuiet: (numberId, chat) => delivery.endQuiet(numberId, home(numberId, chat)),
    thread: (numberId, chat, bot) => delivery.thread(numberId, home(numberId, chat), bot),
    giveAgain: (numberId, chat, mentioning) => delivery.giveAgain(numberId, home(numberId, chat), mentioning),
    setThread: (numberId, chat, ...rest) => delivery.setThread(numberId, home(numberId, chat), ...rest),
  };
}
