import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import type { WaMessage } from "../../shared/whatsapp-wire.ts";
import { WA_NUMBER_MOVES_MS } from "./chat-address.ts";
import { type ChatStore, openChatStore } from "./chat-store.ts";

const N = "n1";
const PHONE = "1555010001@s.whatsapp.net", LID = "2555010001@lid";
const OTHER_PHONE = "1555010002@s.whatsapp.net";
const SELF = "1555010009@s.whatsapp.net", SELF_LID = "2555010009@lid";
const NOW = 1_800_000_000_000;

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
});

function setup() {
  const root = mkdtempSync(join(tmpdir(), "seira-wa-address-"));
  const dir = join(root, "wa"), hidden = new Set<string>();
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const open = (): ChatStore => {
    const store = openChatStore({ dir, now: () => NOW, keepPrivate: (_number, chat) => hidden.has(chat) });
    cleanup.push(() => {
      try {
        store.close();
      } catch {}
    });
    return store;
  };
  const rows = (table: string) => {
    const raw = new DatabaseSync(join(dir, "chats.db"), { readOnly: true });
    try {
      return raw.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map((row) => ({ ...row }));
    } finally {
      raw.close();
    }
  };
  /** Makes the database look as before the store knew the addresses of a chat. */
  const forget = (change = "") => {
    const raw = new DatabaseSync(join(dir, "chats.db"));
    raw.exec(`DROP TABLE wa_address; ${change}`);
    raw.close();
  };
  return { store: open(), open, rows, forget, hidden };
}

/** A message of the other person in the chat that WhatsApp names `chat`. */
const theirs = (chat: string, id: string, more: Partial<WaMessage> = {}): WaMessage => ({
  chat, id, sender: chat, from_me: false, at: NOW - 1_000, kind: "text", text: `text ${id}`, ...more,
});
/** The same, and it names both addresses of the person. */
const known = (chat: string, id: string, more: Partial<WaMessage> = {}) => theirs(chat, id, { sender_alt: chat === PHONE ? LID : PHONE, ...more });
const mine = (chat: string, id: string, more: Partial<WaMessage> = {}) => theirs(chat, id, { sender: SELF, from_me: true, ...more });
const gone = { change: "delete", text: undefined } as const;

const BOTH = [["the phone number", PHONE, LID], ["the LID", LID, PHONE]] as const;

describe("a direct chat with two addresses", () => {
  it.each(BOTH)("is one chat when it began with %s", (_name, first, second) => {
    const { store, rows } = setup();
    store.store(N, known(first, "A"), "live");
    store.store(N, theirs(second, "B"), "live");
    store.store(N, mine(second, "C"), "live");
    expect(rows("wa_chat")).toMatchObject([{ chat_jid: LID }]);
    for (const address of [first, second]) {
      expect(store.chat(N, address)?.chat).toBe(LID);
      expect(store.messages(N, address).map(({ id }) => id).sort()).toEqual(["A", "B", "C"]);
    }
  });

  it.each(BOTH)("finds a message under %s for an edit and a delete under the other address", (_name, first, second) => {
    const { store } = setup();
    store.store(N, known(first, "A"), "live");
    store.store(N, mine(first, "B"), "live");
    for (const [id, make] of [["A", theirs], ["B", mine]] as const) {
      const text = () => store.messages(N, first).find((row) => row.id === id);
      expect(store.store(N, make(second, id, { change: "edit", text: "better" }), "live").outcome).toBe("stored");
      expect(text()).toMatchObject({ text: "better", edited: true });
      expect(store.store(N, make(second, id, gone), "live").outcome).toBe("stored");
      expect(text()).toMatchObject({ text: null, deleted: true });
    }
    expect(store.messages(N, first)).toHaveLength(2);
    expect(store.search(N, "better")).toEqual([]);
  });

  it("puts a reaction and a vote with the message, and finds the file by either address", () => {
    const { store, rows } = setup();
    store.store(N, known(PHONE, "A", { media: { mime: "image/png", size: 3, ref: "r1" } }), "live");
    expect(store.storeReaction(N, { chat: LID, message: "A", sender: LID, emoji: "\u{1F44D}", at: 1 })).toBe("stored");
    expect(store.storeVote(N, { chat: LID, poll: "A", voter: LID, options: ["a".repeat(64)], at: 1 })).toBe("stored");
    expect(rows("wa_reaction")).toMatchObject([{ chat_jid: LID }]);
    expect(rows("wa_vote")).toMatchObject([{ chat_jid: LID }]);
    expect(store.media({ numberId: N, chat: LID, id: "A", sender: PHONE })).toMatchObject({ ref: "r1" });
  });

  it("gives the delivery the same chat for either address", () => {
    const { store } = setup();
    store.store(N, known(PHONE, "A"), "live");
    store.store(N, theirs(LID, "B"), "live");
    const { delivery } = store;
    expect(delivery.dueChats()).toEqual([{ numberId: N, chat: LID }]);
    const due = delivery.due(N, LID);
    expect(due.map(({ message }) => [message.chat, message.id])).toEqual([[LID, "A"], [LID, "B"]]);
    delivery.setOwner(N, LID, "bot", 5);
    delivery.setWaiting(N, LID, true);
    delivery.setThread(N, LID, "bot", "t1");
    expect(delivery.chat(N, PHONE)).toMatchObject({ owner: { bot: "bot" }, waiting: true });
    expect(new Set(delivery.chat(N, LID).otherAddresses)).toEqual(new Set([PHONE, LID]));
    expect(delivery.thread(N, PHONE, "bot")).toBe("t1");
    expect(delivery.context(N, LID, due[1]!.seq, 10)).toHaveLength(2);
    expect(delivery.endQuiet(N, LID)).toBe(true);
    delivery.settle(due);
    expect(delivery.dueChats()).toEqual([]);
  });

  it("tells the delivery an address that only a reaction gave", () => {
    const { store } = setup();
    store.store(N, theirs(LID, "A"), "live");
    store.storeReaction(N, { chat: LID, message: "A", sender: LID, sender_alt: PHONE, emoji: "x", at: 1 });
    expect(store.delivery.chat(N, LID).otherAddresses.sort()).toEqual([PHONE, LID]);
  });

  it("does not take the addresses of the number itself for the ones of the chat", () => {
    const { store, rows } = setup();
    store.store(N, mine("2555010004@lid", "E", { sender_alt: SELF_LID }), "live");
    store.store(N, mine(PHONE, "F", { sender_alt: SELF_LID }), "live");
    expect(rows("wa_chat").map(({ chat_jid }) => chat_jid)).toEqual(["2555010004@lid", PHONE]);
    expect(rows("wa_address")).toEqual([]);
  });

  it("forgets the addresses with the number", () => {
    const { store, rows } = setup();
    store.store(N, known(PHONE, "A"), "live");
    expect(rows("wa_address")).toHaveLength(1);
    store.removeNumber(N);
    expect(rows("wa_address")).toEqual([]);
  });
});

describe("Keep private with one address", () => {
  it.each(BOTH)("covers the messages under both addresses when it names %s", (_name, first, second) => {
    const { store, hidden } = setup();
    store.store(N, known(PHONE, "A"), "live");
    hidden.add(first);
    for (const address of [first, second]) {
      expect(store.store(N, theirs(address, "B"), "live").outcome).toBe("discarded");
      expect(store.messages(N, address)).toEqual([]);
      expect(store.delivery.due(N, address)).toEqual([]);
    }
    expect(store.delivery.dueChats()).toEqual([]);
    store.makePrivate(N, second);
    hidden.clear();
    expect(store.messages(N, PHONE)).toEqual([]);
  });

  it("erases what came under the other address before the store knew that it is the same chat", () => {
    const { store, hidden, rows } = setup();
    hidden.add(PHONE);
    store.store(N, theirs(LID, "A", { media: { mime: "image/png", size: 3, sha256: "c".repeat(64) } }), "live");
    expect(rows("wa_message")).toHaveLength(1);
    expect(store.store(N, known(LID, "B"), "live")).toEqual({ outcome: "discarded", droppedMedia: ["c".repeat(64)] });
    expect(rows("wa_message")).toEqual([]);
  });
});

describe("two stored chats that prove to be one", () => {
  it("become the chat with the LID, and keep every message", () => {
    const { store, rows } = setup();
    store.store(N, theirs(LID, "A"), "live");
    store.store(N, theirs(PHONE, "B", { at: NOW - 500 }), "live");
    store.delivery.setOwner(N, LID, "bot", 5);
    store.delivery.setThread(N, LID, "bot", "t1");
    store.delivery.setWaiting(N, LID, true);
    store.store(N, known(LID, "C"), "live");
    expect(rows("wa_chat")).toMatchObject([{ chat_jid: LID, last_at: NOW - 500, owner_bot: "bot", waiting: 1 }]);
    expect(store.delivery.thread(N, PHONE, "bot")).toBe("t1");
    expect(store.delivery.due(N, PHONE).map(({ message }) => message.id)).toEqual(["A", "B", "C"]);
    expect(store.search(N, "text")).toHaveLength(3);
  });

  it("keep one copy of each message, with its last edit, and erase what was deleted under one address", () => {
    const { store, rows } = setup();
    const file = { mime: "image/png", size: 3, sha256: "d".repeat(64) };
    for (const id of ["same", "edited", "deleted"]) store.store(N, theirs(PHONE, id, { media: file }), "live");
    // The delete came before any copy under this address, so it left a mark.
    store.store(N, theirs(PHONE, "early", gone), "live");
    store.store(N, theirs(LID, "same"), "live");
    store.store(N, theirs(LID, "edited", { change: "edit", text: "better" }), "live");
    store.store(N, theirs(LID, "deleted", gone), "live");
    store.store(N, theirs(LID, "early"), "live");
    expect(rows("wa_message")).toHaveLength(8);

    store.store(N, known(LID, "new"), "live");
    const messages = Object.fromEntries(store.messages(N, PHONE).map((row) => [row.id, row]));
    expect(rows("wa_message")).toHaveLength(5);
    expect(messages.same).toMatchObject({ text: "text same", edited: false, deleted: false });
    expect(messages.edited).toMatchObject({ text: "better", edited: true, deleted: false });
    for (const id of ["deleted", "early"]) expect(messages[id]).toMatchObject({ text: null, deleted: true });
    expect(store.search(N, "deleted")).toEqual([]);
    expect(store.search(N, "early")).toEqual([]);
    expect(store.search(N, "better")).toHaveLength(1);
  });

  it.each(BOTH)("do not give a bot the copy of a message that it got under %s", (_name, first, second) => {
    const { store } = setup();
    for (const chat of [PHONE, LID]) store.store(N, theirs(chat, "A"), "live");
    store.delivery.settle(store.delivery.due(N, first));
    expect(store.delivery.due(N, second)).toHaveLength(1);
    store.store(N, known(PHONE, "B"), "live");
    expect(store.delivery.due(N, PHONE).map(({ message }) => message.id)).toEqual(["B"]);
  });

  it.each(BOTH)("leave a message due that came under %s while a bot gets the messages of the other chat", (_name, first, second) => {
    const { store } = setup();
    store.store(N, theirs(first, "A"), "live");
    store.store(N, theirs(second, "B"), "live");
    const got = store.delivery.due(N, second);
    store.store(N, known(PHONE, "C"), "live");
    store.delivery.settle(got);
    expect(store.delivery.due(N, PHONE).map(({ message }) => message.id)).toEqual(["A", "C"]);
  });

  it("keep the newest reaction and vote of each person", () => {
    const { store, rows } = setup();
    for (const chat of [PHONE, LID]) store.store(N, theirs(chat, "A"), "live");
    const old = "a".repeat(64), newest = "b".repeat(64);
    store.storeReaction(N, { chat: PHONE, message: "A", sender: SELF, emoji: "old", at: 1 });
    store.storeReaction(N, { chat: LID, message: "A", sender: SELF, emoji: "new", at: 2 });
    store.storeVote(N, { chat: PHONE, poll: "A", voter: SELF, options: [newest], at: 2 });
    store.storeVote(N, { chat: LID, poll: "A", voter: SELF, options: [old], at: 1 });
    store.store(N, known(PHONE, "B"), "live");
    expect(rows("wa_reaction")).toMatchObject([{ chat_jid: LID, emoji: "new" }]);
    expect(rows("wa_vote")).toMatchObject([{ chat_jid: LID, choice: JSON.stringify([newest]) }]);
  });

  it("are joined when the store opens, from the messages that it has", () => {
    const { store, open, rows, forget } = setup();
    store.store(N, theirs(PHONE, "A"), "live");
    store.store(N, theirs(LID, "B"), "live");
    store.close();
    forget(`UPDATE wa_message SET sender_alt = '${LID}' WHERE id = 'A'`);
    const again = open();
    expect(rows("wa_chat")).toMatchObject([{ chat_jid: LID }]);
    expect(again.messages(N, PHONE).map(({ id }) => id).sort()).toEqual(["A", "B"]);
    again.store(N, theirs(LID, "A", gone), "live");
    expect(again.messages(N, PHONE).find(({ id }) => id === "A")).toMatchObject({ deleted: true });
  });

  it("do not learn addresses from a group when the store opens", () => {
    const { store, open, rows, forget } = setup();
    store.store(N, theirs("120363000000000001@g.us", "A", { sender: PHONE, sender_alt: LID }), "live");
    store.close();
    forget();
    open();
    expect(rows("wa_address")).toEqual([]);
  });

  it("keep the earliest end of a message", () => {
    for (const [first, second] of [[NOW + 10, undefined], [undefined, NOW + 10], [NOW + 10, NOW + 50], [NOW + 50, NOW + 10]]) {
      const { store, rows } = setup();
      store.store(N, theirs(PHONE, "A", first === undefined ? {} : { expires_at: first }), "live");
      store.store(N, theirs(LID, "A", second === undefined ? {} : { expires_at: second }), "live");
      store.store(N, known(PHONE, "B"), "live");
      expect(rows("wa_message").map(({ id, expires_at }) => [id, expires_at])).toEqual([["A", NOW + 10], ["B", null]]);
    }
  });

  it.each(BOTH)("keep a message due whose edit came first under %s", (_name, first, second) => {
    const { store } = setup();
    const file = { mime: "image/png", size: 3, ref: "r1" };
    store.store(N, theirs(first, "A", { change: "edit", text: "better" }), "live");
    store.store(N, theirs(second, "A", { media: file }), "live");
    store.store(N, known(PHONE, "B"), "live");
    expect(store.delivery.due(N, LID).map(({ message }) => [message.id, message.text])).toEqual([["A", "better"], ["B", "text B"]]);
    expect(store.media({ numberId: N, chat: LID, id: "A", sender: second })).toMatchObject({ ref: "r1" });
  });

  it("keep a message due when both copies have an edit", () => {
    const { store } = setup();
    store.store(N, theirs(PHONE, "A", { change: "edit", text: "better" }), "live");
    store.store(N, theirs(LID, "A"), "live");
    store.store(N, theirs(LID, "A", { change: "edit", text: "best" }), "live");
    store.store(N, known(PHONE, "B"), "live");
    expect(store.delivery.due(N, LID).map(({ message }) => message.text)).toEqual(["best", "text B"]);
  });

  it("keep the messages of both people that have the same id, and drop the files and reactions of a deleted one", () => {
    const { store, rows } = setup();
    const file = { mime: "image/png", size: 3, sha256: "e".repeat(64) };
    store.store(N, mine(PHONE, "A"), "live");
    store.store(N, theirs(LID, "A"), "live");
    store.store(N, theirs(PHONE, "D", { media: file }), "live");
    store.storeReaction(N, { chat: PHONE, message: "D", sender: SELF, emoji: "x", at: 1 });
    store.storeVote(N, { chat: PHONE, poll: "D", voter: SELF, options: [], at: 1 });
    store.store(N, theirs(LID, "D", gone), "live");
    expect(store.store(N, known(PHONE, "B"), "live").droppedMedia).toEqual([file.sha256]);
    expect(store.messages(N, LID).filter(({ id }) => id === "A").map(({ fromMe }) => fromMe).sort()).toEqual([false, true]);
    expect(rows("wa_reaction")).toEqual([]);
    expect(rows("wa_vote")).toEqual([]);
  });

  it("drop the file of a copy that goes", () => {
    const { store } = setup();
    const file = (sha256: string) => ({ media: { mime: "image/png", size: 3, sha256 } });
    store.store(N, theirs(PHONE, "A", file("a".repeat(64))), "live");
    store.store(N, theirs(LID, "A", file("b".repeat(64))), "live");
    expect(store.store(N, known(PHONE, "B"), "live").droppedMedia).toEqual(["b".repeat(64)]);
  });

  it("keep the quiet period, and are new only when both were", () => {
    const { store } = setup();
    store.delivery.historyDone(N);
    store.store(N, theirs(LID, "A"), "live");
    expect(store.delivery.chat(N, LID).isNew).toBe(true);
    store.store(N, theirs(PHONE, "O"), "history");
    store.store(N, mine(PHONE, "M"), "live");
    const { quietUntil } = store.delivery.chat(N, PHONE);
    expect(quietUntil).toBeGreaterThan(NOW);
    store.store(N, known(LID, "B"), "live");
    expect(store.delivery.chat(N, LID)).toMatchObject({ isNew: false, quietUntil });
  });

  it.each([
    ["an older message", [["O", -50]], false],
    ["an older message after an older call", [["C", -90, "call"], ["O", -50]], false],
    ["only an older call", [["C", -90, "call"]], true],
    ["a newer message", [["O", 50]], true],
    ["a copy of the first message with another time", [["A", -50]], true],
  ] as [string, [string, number, WaMessage["kind"]?][], boolean][])("are new or not after the history brings %s", (_name, history, isNew) => {
    const { store } = setup();
    store.delivery.historyDone(N);
    store.store(N, theirs(LID, "A"), "live");
    store.storeMany(N, history.map(([id, after, kind = "text"]) => theirs(LID, id, { at: NOW + after * 1_000, kind })), "history");
    expect(store.delivery.chat(N, LID).isNew).toBe(isNew);
  });

  it("settle after a stop only what the line of the bot was for", () => {
    const { store } = setup();
    store.store(N, theirs(PHONE, "A"), "live");
    store.store(N, theirs(LID, "B"), "live");
    store.delivery.markShown(store.delivery.due(N, LID));
    store.store(N, known(LID, "C"), "live");
    expect(store.delivery.due(N, LID).map(({ message, shown }) => [message.id, shown])).toEqual([["A", false], ["B", true], ["C", false]]);
  });
});

describe("a phone number that goes to a new person", () => {
  const BOB_LID = "2555010002@lid", LATER = NOW + 1_000;
  /** A message of the new person, in the chat that WhatsApp names by the number. */
  const bobs = (id: string, more: Partial<WaMessage> = {}) => theirs(PHONE, id, { sender_alt: BOB_LID, at: LATER, ...more });
  const contents = (store: ChatStore, chat: string) => store.messages(N, chat).map(({ id, text, deleted }) => [id, text, deleted]);

  /** Ann wrote, a bot has the chat, and Ann reacted and voted. */
  function anns(chat: string, told: boolean) {
    const all = setup();
    const { store } = all;
    store.store(N, (told ? known : theirs)(chat, "A", { at: NOW }), "live");
    store.storeReaction(N, { chat, message: "A", sender: chat, emoji: "ann", at: 1 });
    store.storeVote(N, { chat, poll: "A", voter: chat, options: ["a".repeat(64)], at: 1 });
    store.delivery.setOwner(N, chat, "bot", 5);
    store.delivery.setThread(N, chat, "bot", "t1");
    return all;
  }

  function expectApart({ store, rows }: ReturnType<typeof setup>, annsChat: string) {
    const { delivery } = store;
    // Every kind of event, with both addresses and with the number alone.
    for (const alt of [{ sender_alt: BOB_LID }, { sender_alt: undefined }]) {
      store.store(N, bobs("A", { ...alt, change: "edit", text: "changed" }), "live");
      store.store(N, bobs("A", { ...alt, ...gone }), "live");
      store.storeReaction(N, { chat: PHONE, message: "A", sender: PHONE, ...alt, emoji: "bob", at: 9 });
      store.storeVote(N, { chat: PHONE, poll: "A", voter: PHONE, voter_alt: alt.sender_alt, options: [], at: 9 });
      store.store(N, bobs(`B-${alt.sender_alt}`, alt), "live");
    }
    store.store(N, mine(PHONE, "to-bob", { at: LATER }), "live");
    expect(contents(store, annsChat)).toEqual([["A", "text A", false]]);
    expect(rows("wa_reaction").filter(({ chat_jid }) => chat_jid === annsChat)).toMatchObject([{ emoji: "ann" }]);
    expect(rows("wa_vote").filter(({ chat_jid }) => chat_jid === annsChat)).toMatchObject([{ choice: JSON.stringify(["a".repeat(64)]) }]);
    expect(delivery.chat(N, annsChat).owner?.bot).toBe("bot");
    expect(delivery.thread(N, annsChat, "bot")).toBe("t1");

    for (const address of [PHONE, BOB_LID]) {
      expect(store.chat(N, address)?.chat).toBe(BOB_LID);
      expect(store.messages(N, address).map(({ id }) => id).sort()).toEqual(["A", `B-${BOB_LID}`, "B-undefined", "to-bob"]);
      expect(delivery.chat(N, address).owner).toBeUndefined();
      expect(delivery.thread(N, address, "bot")).toBeUndefined();
      expect(delivery.context(N, address, 1_000, 30).map(({ text }) => text)).not.toContain("text A");
    }
    expect(delivery.due(N, annsChat).map(({ message }) => message.id)).toEqual(["A"]);
  }

  it.each(BOTH)("gives that person another chat when the old one began with %s", (_name, first) => {
    const all = anns(first, true);
    expectApart(all, LID);
  });

  it.each([
    ["a message", (store: ChatStore) => store.store(N, bobs("A"), "live")],
    ["an edit", (store: ChatStore) => store.store(N, bobs("A", { change: "edit", text: "changed" }), "live")],
    ["a delete", (store: ChatStore) => store.store(N, bobs("A", gone), "live")],
    ["a reaction", (store: ChatStore) => store.storeReaction(N, { chat: PHONE, message: "A", sender: PHONE, sender_alt: BOB_LID, emoji: "bob", at: LATER })],
    ["a vote", (store: ChatStore) => store.storeVote(N, { chat: PHONE, poll: "A", voter: PHONE, voter_alt: BOB_LID, options: [], at: LATER })],
  ])("keeps the old chat as it is when the first event is %s", (_kind, event) => {
    const { store, rows } = anns(PHONE, true);
    event(store);
    expect(contents(store, LID)).toEqual([["A", "text A", false]]);
    expect(rows("wa_reaction").filter(({ chat_jid }) => chat_jid === LID)).toMatchObject([{ emoji: "ann" }]);
    expect(rows("wa_vote").filter(({ chat_jid }) => chat_jid === LID)).toHaveLength(1);
    // The number alone means the new person from now on.
    store.store(N, bobs("A", { sender_alt: undefined, ...gone }), "live");
    expect(contents(store, LID)).toEqual([["A", "text A", false]]);
  });

  it("also knows the new person by a chat under the LID", () => {
    const { store } = anns(PHONE, true);
    store.store(N, theirs(BOB_LID, "B", { sender_alt: PHONE, at: LATER }), "live");
    store.store(N, theirs(PHONE, "C", { at: LATER }), "live");
    expect(store.messages(N, BOB_LID).map(({ id }) => id).sort()).toEqual(["B", "C"]);
    // An event of the old person that still names the number does not take it back.
    store.store(N, known(LID, "D", { at: LATER + 1 }), "live");
    store.store(N, theirs(PHONE, "E", { at: LATER + 2 }), "live");
    expect(store.messages(N, BOB_LID).map(({ id }) => id).sort()).toEqual(["B", "C", "E"]);
    expect(store.messages(N, LID).map(({ id }) => id).sort()).toEqual(["A", "D"]);
  });

  it("does not give the number back for an old message, and puts it in the chat of its time", () => {
    const { store, rows } = anns(PHONE, true);
    store.store(N, bobs("B"), "live");
    store.store(N, known(PHONE, "old", { at: NOW - 5_000 }), "history");
    store.store(N, mine(PHONE, "to-ann", { at: NOW + 1 }), "history");
    store.store(N, mine(PHONE, "to-bob", { at: LATER + 1 }), "history");
    store.store(N, theirs(PHONE, "C", { at: LATER }), "live");
    expect(store.messages(N, LID).map(({ id }) => id).sort()).toEqual(["A", "old", "to-ann"]);
    expect(store.messages(N, PHONE).map(({ id }) => id).sort()).toEqual(["B", "C", "to-bob"]);
    expect(rows("wa_address")).toHaveLength(2);
  });

  const DAY = 24 * 60 * 60_000;
  const day = (count: number) => NOW + count * DAY;
  /** Every order of `items`. */
  const orders = <T,>(items: T[]): T[][] =>
    items.length === 0 ? [[]] : items.flatMap((item, at) => orders(items.toSpliced(at, 1)).map((rest) => [item, ...rest]));

  type Arrival = [message: WaMessage, source: "live" | "history"];
  const ONCE: Arrival[] = [
    [known(PHONE, "ann-0", { at: day(0) }), "history"],
    [known(LID, "ann-stale", { at: day(150) }), "live"],
    [bobs("bob-100", { at: day(100) }), "live"],
    [theirs(BOB_LID, "bob-101", { at: day(101) }), "history"],
    [theirs(PHONE, "number-99", { at: day(99) }), "live"],
  ];
  const BACK: Arrival = [known(PHONE, "ann-200", { at: day(200) }), "live"];
  // WhatsApp names the chat of the first person only by the LID, and the second one wrote twice in a day.
  const BY_LID: Arrival[] = [
    [known(LID, "ann-0", { at: day(0) }), "history"],
    [known(LID, "ann-200", { at: day(200) }), "live"],
    [bobs("bob-100", { at: day(100) }), "live"],
    [bobs("bob-sooner", { at: day(99.96) }), "history"],
  ];
  const MANY_DAYS: Arrival[] = [
    ...[0, 90, 90.04].map((at): Arrival => [known(LID, `ann-${at}`, { at: day(at) }), "history"]),
    [bobs("bob-100", { at: day(100) }), "live"],
    [known(LID, "ann-stale", { at: day(150) }), "live"],
  ];
  // The first person wrote before and after the second one, on the day on which the number moved.
  const SAME_DAY: Arrival[] = [
    [known(LID, "ann-before", { at: day(99.96) }), "live"],
    [known(LID, "ann-after", { at: day(100.04) }), "live"],
    [bobs("bob-100", { at: day(100) }), "live"],
  ];
  // The first sighting of the new person is under the LID, and a later one is under the number.
  const NEW_BY_LID: Arrival[] = [
    [bobs("bob-50", { at: day(50) }), "history"],
    [known(LID, "ann-60", { at: day(60) }), "live"],
    [known(PHONE, "ann-100", { at: day(100) }), "live"],
  ];
  it.each([
    ["from a person who was seen under the LID for many days", MANY_DAYS, { [-300]: LID, 81: LID, 95.01: LID, 96: BOB_LID, 160: BOB_LID, 400: BOB_LID }],
    ["on a day on which both wrote", SAME_DAY, { 50: LID, 99.97: LID, 100.05: BOB_LID, 400: BOB_LID }],
    ["to a person who is first seen under the LID", NEW_BY_LID, { 0: BOB_LID, 54: BOB_LID, 56: LID, 70: LID, 400: LID }],
    ["from a person whose chat has the LID", BY_LID, { [-300]: LID, 49.9: LID, 49.99: BOB_LID, 400: BOB_LID }],
    ["to another person", ONCE, { [-300]: LID, 45: LID, 55: BOB_LID, 140: BOB_LID, 160: BOB_LID, 400: BOB_LID }],
    ["to another person and back", [...ONCE, BACK], { [-300]: LID, 45: LID, 55: BOB_LID, 140: BOB_LID, 160: LID, 400: LID }],
  ])("has the same owners in every order of the events when it goes %s", (_name, events, owners) => {
    const { store } = setup();
    const rowsOf = (number: string) => store.messages(number, LID).length + store.messages(number, BOB_LID).length;
    for (const [index, order] of orders(events).entries()) {
      // Each order has a WhatsApp number of its own, because a new store for each one is slow.
      const number = `${N}-${index}`;
      for (const [message, source] of order) store.store(number, message, source);
      const label = order.map(([{ id }]) => id).join(", ");
      for (const [at, owner] of Object.entries(owners)) {
        const id = owner === LID ? "ann" : "bob";
        for (const source of ["live", "history"] as const) store.store(number, theirs(PHONE, `${id}-${source}-${at}`, { at: day(Number(at)) }), source);
      }
      const strangers = (chat: string, own: string) => store.messages(number, chat).map(({ id }) => id).filter((id) => !id.startsWith(own) && id !== "number-99");
      expect(strangers(LID, "ann"), label).toEqual([]);
      expect(strangers(BOB_LID, "bob"), label).toEqual([]);
      expect(rowsOf(number), label).toBe(order.length + 2 * Object.keys(owners).length);
    }
  }, 60_000);

  it.each([["while it runs", false], ["when it opens", true]])("lets a chat without a LID keep the number when the store learns of an older owner %s", (_when, isLater) => {
    const { store, open, forget } = setup();
    store.store(N, theirs(PHONE, "bob", { at: day(300) }), "live");
    store.store(N, isLater ? theirs(LID, "ann", { at: day(0) }) : known(PHONE, "ann", { at: day(0) }), "history");
    store.close();
    if (isLater) forget(`UPDATE wa_message SET sender_alt = '${PHONE}' WHERE id = 'ann'`);
    const again = open();
    again.store(N, theirs(PHONE, "next", { at: day(301) }), "live");
    expect(again.messages(N, LID).map(({ id }) => id)).toEqual(["ann"]);
    expect(again.messages(N, PHONE).map(({ id }) => id).sort()).toEqual(["bob", "next"]);
    // A person who comes much later does not get that chat, and the LID of its own person does.
    again.store(N, theirs(PHONE, "third", { sender_alt: "2555010003@lid", at: day(400) }), "live");
    expect(again.messages(N, "2555010003@lid").map(({ id }) => id)).toEqual(["third"]);
    again.store(N, bobs("told", { at: day(302) }), "live");
    expect(again.messages(N, BOB_LID).map(({ id }) => id).sort()).toEqual(["bob", "next", "told"]);
  });

  it("does not give a chat that is set apart to a known person whose event still names the number", () => {
    const { store } = setup();
    store.store(N, theirs(PHONE, "bob", { at: day(300) }), "live");
    store.store(N, known(PHONE, "ann", { at: day(0) }), "history");
    store.store(N, known(LID, "ann-stale", { at: day(301) }), "live");
    expect(store.messages(N, LID).map(({ id }) => id).sort()).toEqual(["ann", "ann-stale"]);
    expect(store.messages(N, PHONE).map(({ id }) => id)).toEqual(["bob"]);
  });

  it("finds the addresses of a chat with an index, so a large store opens fast", () => {
    const { store, rows } = setup();
    store.store(N, known(PHONE, "A"), "live");
    expect(rows("wa_address")).toHaveLength(1);
    const raw = new DatabaseSync(store.file);
    try {
      const plan = raw.prepare("EXPLAIN QUERY PLAN SELECT DISTINCT address FROM wa_address WHERE number_id = ? AND chat_jid = ? ORDER BY address").all(N, LID);
      expect(plan.map(({ detail }) => detail)).toEqual([expect.stringContaining("wa_address_chat (number_id=? AND chat_jid=?)")]);
    } finally {
      raw.close();
    }
  });

  it("gives the number back when WhatsApp names the chat of the old person by it again", () => {
    const { store } = anns(PHONE, true);
    store.store(N, bobs("B"), "live");
    store.store(N, known(PHONE, "back", { at: LATER + 5 }), "live");
    expect(store.messages(N, PHONE).map(({ id }) => id).sort()).toEqual(["A", "back"]);
  });

  it("sets a chat apart whose LID was never told, after a long silence", () => {
    const all = anns(PHONE, false);
    const { store, rows } = all;
    const at = NOW + WA_NUMBER_MOVES_MS + 1;
    store.store(N, bobs("first", { at }), "live");
    const apart = String(rows("wa_chat").find(({ owner_bot }) => owner_bot === "bot")!.chat_jid);
    expect([PHONE, LID, BOB_LID]).not.toContain(apart);
    expect(contents(store, BOB_LID)).toEqual([["first", "text first", false]]);
    store.store(N, theirs(PHONE, "A", { at, ...gone }), "live");
    expect(contents(store, apart)).toEqual([["A", "text A", false]]);
    expect(store.delivery.thread(N, PHONE, "bot")).toBeUndefined();
    expect(store.delivery.thread(N, apart, "bot")).toBe("t1");
    expect(store.delivery.due(N, apart).map(({ message }) => message.id)).toEqual(["A"]);
    // An old message goes to the person who had the number then.
    store.store(N, mine(PHONE, "to-ann", { at: NOW }), "history");
    expect(store.messages(N, apart).map(({ id }) => id).sort()).toEqual(["A", "to-ann"]);
  });

  const LONG = WA_NUMBER_MOVES_MS + 1;
  it.each([
    ["the number itself wrote after the silence", NOW - LONG, NOW - 1, NOW, false],
    ["the message is much older than the chat", NOW, undefined, NOW - LONG, false],
    ["the silence is short", NOW - WA_NUMBER_MOVES_MS, undefined, NOW, true],
    ["the message is only a little older", NOW, undefined, NOW - WA_NUMBER_MOVES_MS, true],
    ["the other person never wrote", undefined, NOW - LONG, NOW, true],
  ])("measures the silence of the other person when %s", (_when, theirsAt, mineAt, at, joins) => {
    const { store } = setup();
    if (theirsAt !== undefined) store.store(N, theirs(PHONE, "A", { at: theirsAt }), "live");
    if (mineAt !== undefined) store.store(N, mine(PHONE, "M", { at: mineAt }), "live");
    const before = store.messages(N, PHONE).length;
    store.store(N, theirs(BOB_LID, "B", { sender_alt: PHONE, at }), "history");
    expect(store.messages(N, BOB_LID)).toHaveLength(joins ? before + 1 : 1);
  });

  it("sets a chat apart that a bot had, also when its messages are gone", () => {
    const { store, rows } = setup();
    store.store(N, mine(PHONE, "M", { at: NOW }), "live");
    store.delivery.setOwner(N, PHONE, "bot", NOW - LONG);
    store.store(N, bobs("B", { at: NOW }), "live");
    expect(store.delivery.chat(N, PHONE).owner).toBeUndefined();
    expect(rows("wa_chat")).toHaveLength(2);
  });

  it.each([["older", NOW - 5], ["newer", NOW + 5]])("gives a stored chat under the number only to the LID that its messages name, when the other chat is %s", (_which, at) => {
    const { store, open, forget } = setup();
    store.store(N, theirs(PHONE, "B", { at: NOW }), "live");
    store.store(N, theirs(LID, "A", { at }), "live");
    store.close();
    forget(`UPDATE wa_message SET sender_alt = CASE id WHEN 'A' THEN '${PHONE}' ELSE '${BOB_LID}' END`);
    const again = open();
    expect(again.messages(N, LID).map(({ id }) => id)).toEqual(["A"]);
    expect(again.messages(N, BOB_LID).map(({ id }) => id)).toEqual(["B"]);
  });

  it("does not count the addresses of the number itself as another person when the store opens", () => {
    const { store, open, forget } = setup();
    store.store(N, theirs(PHONE, "A"), "live");
    store.store(N, mine(PHONE, "M", { sender_alt: SELF_LID }), "live");
    store.close();
    forget(`UPDATE wa_message SET sender_alt = '${LID}' WHERE id = 'A'`);
    expect(open().messages(N, LID).map(({ id }) => id).sort()).toEqual(["A", "M"]);
  });

  it("sets a stored chat apart that already holds two people", () => {
    const { store, open, rows, forget } = setup();
    store.store(N, theirs(PHONE, "A"), "live");
    store.store(N, theirs(PHONE, "B"), "live");
    store.close();
    forget(`UPDATE wa_message SET sender_alt = CASE id WHEN 'A' THEN '${LID}' ELSE '${BOB_LID}' END`);
    const again = open();
    for (const address of [PHONE, LID, BOB_LID]) expect(again.messages(N, address)).toEqual([]);
    expect(rows("wa_message")).toHaveLength(2);
  });

  it("keeps the chats of both people private when the number is in Keep private", () => {
    const { store, hidden, rows } = setup();
    store.store(N, known(PHONE, "A"), "live");
    store.store(N, bobs("B"), "live");
    hidden.add(PHONE);
    expect(store.messages(N, LID)).toEqual([]);
    expect(store.messages(N, BOB_LID)).toEqual([]);
    store.makePrivate(N, PHONE);
    expect(rows("wa_message")).toEqual([]);
  });

  it("follows a person who gets another number", () => {
    const { store, rows } = setup();
    store.store(N, known(PHONE, "A"), "live");
    store.store(N, theirs(OTHER_PHONE, "B", { sender_alt: LID, at: LATER }), "live");
    store.store(N, theirs(OTHER_PHONE, "A", { at: LATER, ...gone }), "live");
    expect(rows("wa_chat")).toMatchObject([{ chat_jid: LID }]);
    expect(contents(store, LID)).toEqual([["A", null, true], ["B", "text B", false]]);
  });
});

describe("the notice of a message that was unreadable", () => {
  const notice = (chat: string, more: Partial<WaMessage> = {}) => theirs(chat, "A", { kind: "unsupported", text: undefined, ...more });
  const texts = (store: ChatStore) => store.delivery.due(N, PHONE).map(({ message }) => message.text);
  const SOURCES = BOTH.flatMap(([name, first, second]) => (["live", "history"] as const).map((source) => [name, source, first, second] as const));

  it.each(SOURCES)("under %s gives its place to the message under the other address (%s)", (_name, source, first, second) => {
    const { store } = setup();
    store.store(N, notice(first), "live");
    // This message is the first one that names both addresses.
    expect(store.store(N, known(second, "A"), source).outcome).toBe("stored");
    expect(store.messages(N, PHONE)).toMatchObject([{ kind: "text", text: "text A" }]);
    expect(texts(store)).toEqual(["text A"]);
  });

  it.each(SOURCES)("under %s gives its place when the two chats become one later (%s)", (_name, source, first, second) => {
    const { store } = setup();
    store.store(N, notice(first), "live");
    store.store(N, theirs(second, "A"), source);
    store.store(N, known(PHONE, "B"), "live");
    expect(store.messages(N, PHONE).map(({ id, kind }) => [id, kind]).sort()).toEqual([["A", "text"], ["B", "text"]]);
    expect(texts(store)).toEqual(["text A", "text B"]);
  });

  it.each(BOTH)("under %s that a bot got does not make an old message due", (_name, first, second) => {
    const { store } = setup();
    store.store(N, notice(first), "live");
    store.delivery.settle(store.delivery.due(N, first));
    store.store(N, theirs(second, "A"), "history");
    store.store(N, known(PHONE, "B"), "live");
    expect(texts(store)).toEqual(["text B"]);
  });

  it.each(BOTH)("under %s that a bot got leaves the message itself due", (_name, first, second) => {
    const { store } = setup();
    store.store(N, notice(first), "live");
    store.delivery.settle(store.delivery.due(N, first));
    store.store(N, theirs(second, "A"), "live");
    store.store(N, known(PHONE, "B"), "live");
    expect(texts(store)).toEqual(["text A", "text B"]);
  });

  it.each(BOTH)("does not replace a message under %s that a bot got", (_name, first, second) => {
    const { store } = setup();
    store.store(N, theirs(first, "A"), "live");
    store.delivery.settle(store.delivery.due(N, first));
    store.store(N, notice(second), "live");
    store.store(N, known(PHONE, "B"), "live");
    expect(store.messages(N, PHONE).find(({ id }) => id === "A")).toMatchObject({ kind: "text", text: "text A" });
    expect(texts(store)).toEqual(["text B"]);
  });
});
