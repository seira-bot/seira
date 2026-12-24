import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import type { WaMessage } from "../../shared/whatsapp-wire.ts";
import { type ChatStore, openChatStore } from "./chat-store.ts";

const N = "n1";
const PHONE = "1555010001@s.whatsapp.net", LID = "2555010001@lid";
const OTHER_PHONE = "1555010002@s.whatsapp.net", OTHER_LID = "2555010002@lid";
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
    expect(rows("wa_chat")).toMatchObject([{ chat_jid: first }]);
    for (const address of [first, second]) {
      expect(store.chat(N, address)?.chat).toBe(first);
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
    expect(rows("wa_reaction")).toMatchObject([{ chat_jid: PHONE }]);
    expect(rows("wa_vote")).toMatchObject([{ chat_jid: PHONE }]);
    expect(store.media({ numberId: N, chat: LID, id: "A", sender: PHONE })).toMatchObject({ ref: "r1" });
  });

  it("gives the delivery the same chat for either address", () => {
    const { store } = setup();
    store.store(N, known(PHONE, "A"), "live");
    store.store(N, theirs(LID, "B"), "live");
    const { delivery } = store;
    expect(delivery.dueChats()).toEqual([{ numberId: N, chat: PHONE }]);
    const due = delivery.due(N, LID);
    expect(due.map(({ message }) => [message.chat, message.id])).toEqual([[PHONE, "A"], [PHONE, "B"]]);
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

  it("does not join the chats of two people", () => {
    const { store, rows } = setup();
    store.store(N, known(PHONE, "A"), "live");
    store.store(N, known(OTHER_PHONE, "B", { sender_alt: OTHER_LID }), "live");
    // The phone number went to another person: the chat of the first one stays apart.
    store.store(N, theirs(OTHER_LID, "C", { sender_alt: PHONE }), "live");
    store.store(N, theirs("2555010003@lid", "D", { sender_alt: PHONE }), "live");
    // The two addresses of the number itself say nothing about the chat.
    store.store(N, mine("2555010004@lid", "E", { sender_alt: SELF_LID }), "live");
    expect(rows("wa_chat").map(({ chat_jid }) => chat_jid)).toEqual([PHONE, OTHER_PHONE, "2555010003@lid", "2555010004@lid"]);
    expect(store.messages(N, PHONE).map(({ id }) => id)).toEqual(["A"]);
  });

  it("forgets the addresses with the number", () => {
    const { store, rows } = setup();
    store.store(N, known(PHONE, "A"), "live");
    expect(rows("wa_address")).toHaveLength(2);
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
  it("become the chat with the phone number, and keep every message", () => {
    const { store, rows } = setup();
    store.store(N, theirs(LID, "A"), "live");
    store.store(N, theirs(PHONE, "B", { at: NOW - 500 }), "live");
    store.delivery.setOwner(N, LID, "bot", 5);
    store.delivery.setThread(N, LID, "bot", "t1");
    store.delivery.setWaiting(N, LID, true);
    store.store(N, known(LID, "C"), "live");
    expect(rows("wa_chat")).toMatchObject([{ chat_jid: PHONE, last_at: NOW - 500, owner_bot: "bot", waiting: 1 }]);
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
    expect(rows("wa_reaction")).toMatchObject([{ chat_jid: PHONE, emoji: "new" }]);
    expect(rows("wa_vote")).toMatchObject([{ chat_jid: PHONE, choice: JSON.stringify([newest]) }]);
  });

  it("are joined when the store opens, from the messages that it has", () => {
    const { store, open, rows, forget } = setup();
    store.store(N, known(PHONE, "A"), "live");
    store.store(N, theirs(OTHER_LID, "B"), "live");
    store.close();
    forget(`UPDATE wa_message SET chat_jid = '${LID}' WHERE id = 'B'; UPDATE wa_chat SET chat_jid = '${LID}' WHERE chat_jid = '${OTHER_LID}'`);
    const again = open();
    expect(rows("wa_chat")).toMatchObject([{ chat_jid: PHONE }]);
    expect(again.messages(N, LID).map(({ id }) => id).sort()).toEqual(["A", "B"]);
    again.store(N, theirs(LID, "A", gone), "live");
    expect(again.messages(N, PHONE).find(({ id }) => id === "A")).toMatchObject({ deleted: true });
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
