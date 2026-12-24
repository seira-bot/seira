import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import type { WaMessage } from "../../shared/whatsapp-wire.ts";
import { openChatStore } from "./chat-store.ts";

// Two chats of one person, by the phone number and by the LID. No test sends a message back to the number except the last
// block: WhatsApp gives no copy to the device that sent it.
const ANN = "1555010001@s.whatsapp.net", ANN_LID = "7001@lid", BEN = "1555010002@s.whatsapp.net", SELF = "1555010009@s.whatsapp.net", GROUP = "120363000000000001@g.us";
const NOW = new Date(2027, 0, 15, 12).getTime();
const QUIET = NOW + 30 * 60_000;

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "seira-wa-person-"));
  const hidden = new Set<string>();
  const open = () => {
    const chats = openChatStore({ dir, now: () => NOW, keepPrivate: (_number, chat) => hidden.has(chat) });
    cleanup.push(() => { try { chats.close(); } catch {} });
    return chats;
  };
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const chats = open();
  chats.delivery.historyDone("n1");
  const start = (id: string, chat = ANN, dailyLimit = 5) => chats.outbox.prepare({ numberId: "n1", chat, id, bot: "b1", text: `sent ${id}`, self: SELF, dailyLimit });
  const receive = (chat: string, id: string, more: Partial<WaMessage> = {}) => chats.store("n1", { chat, id, sender: chat, from_me: false, at: NOW, kind: "text", text: `words of ${id}`, ...more }, "live");
  const phone = (chat: string, id: string) => receive(chat, id, { from_me: true, sender: SELF });
  const ids = (chat: string) => chats.messages("n1", chat).map((message) => message.id).sort();
  const state = (chat: string) => chats.delivery.chat("n1", chat);
  return { chats, open, hidden, start, receive, phone, ids, state };
}

describe("a bot starts with the phone number, and the person answers by the LID", () => {
  it("is one chat with the owner, the conversation and the place in the limit", () => {
    const { chats, start, receive, ids, state } = setup();
    expect(start("S1", ANN, 1)).toEqual({ ok: true });
    chats.delivery.setOwner("n1", ANN, "b1", NOW);
    chats.delivery.setThread("n1", ANN, "b1", "t1");
    receive(ANN_LID, "A1", { sender_alt: ANN });
    expect(chats.outbox.chats("n1")).toEqual([ANN_LID]);
    for (const chat of [ANN, ANN_LID]) {
      expect(ids(chat), chat).toEqual(["A1", "S1"]);
      expect(state(chat), chat).toMatchObject({ owner: { bot: "b1" }, isNew: true });
      expect(chats.chatOf("n1", chat), chat).toBe(ANN_LID);
      expect(chats.delivery.thread("n1", chat, "b1"), chat).toBe("t1");
      expect(chats.delivery.due("n1", chat).map(({ message }) => message.id), chat).toEqual(["A1"]);
      expect(chats.outbox.sent("n1", chat, "S1"), chat).toMatchObject({ bot: "b1" });
    }
    expect(chats.delivery.chatOfThread("b1", "t1")).toEqual({ numberId: "n1", chat: ANN_LID });
    expect(state(ANN_LID).otherAddresses).toContain(ANN);
    // The person counts once, and nobody else has a place.
    expect(start("S2", ANN_LID, 1)).toEqual({ ok: true });
    expect(start("S3", BEN, 1)).toMatchObject({ ok: false, reason: "limit" });
    expect(ids(ANN)).toEqual(["A1", "S1", "S2"]);
  });

  it("knows a send that failed after the chats were joined", () => {
    const { chats, start, receive, ids } = setup();
    start("S1");
    receive(ANN_LID, "A1", { sender_alt: ANN });
    expect(chats.outbox.settle("n1", "S1", "failed")).toBe(false);
    expect(ids(ANN_LID)).toEqual(["A1"]);
  });
});

describe("the LID chat was there before the two addresses were known to be one person", () => {
  it.each([["the LID", ANN_LID, ANN], ["the phone number", ANN, ANN_LID]])("joins when a message by %s says so: quiet, waiting, owner and age", (_name, chat, alt) => {
    const { chats, start, receive, phone, ids, state } = setup();
    chats.store("n1", { chat: ANN_LID, id: "OLD", sender: ANN_LID, from_me: false, at: NOW - 1, kind: "text", text: "old" }, "history");
    phone(ANN_LID, "P1");
    chats.delivery.setWaiting("n1", ANN_LID, true);
    chats.delivery.setOwner("n1", ANN_LID, "b2", NOW - 5);
    start("S1");
    chats.delivery.setOwner("n1", ANN, "b1", NOW);
    expect(state(ANN).quietUntil).toBeUndefined();
    receive(chat, "A1", { sender_alt: alt });
    expect(chats.outbox.chats("n1")).toEqual([ANN_LID]);
    for (const one of [ANN, ANN_LID]) {
      expect(state(one), one).toMatchObject({ quietUntil: QUIET, waiting: true, owner: { bot: "b1", activeAt: NOW }, isNew: false });
      expect(ids(one), one).toEqual(["A1", "OLD", "P1", "S1"]);
    }
    // What comes later by either address goes there too.
    chats.delivery.endQuiet("n1", ANN);
    expect(state(ANN_LID).quietUntil).toBeUndefined();
    phone(ANN, "P2");
    expect(state(ANN_LID).quietUntil).toBe(QUIET);
    expect(chats.outbox.chats("n1")).toEqual([ANN_LID]);
  });

  it("keeps the quiet period of the phone-number chat, the newest owner of the LID chat, and one copy of a message", () => {
    const { chats, receive, phone, ids, state } = setup();
    phone(ANN, "P1");
    chats.delivery.setOwner("n1", ANN, "b1", NOW - 5);
    receive(ANN_LID, "A1");
    receive(ANN, "A1", { sender: ANN_LID });
    chats.delivery.setOwner("n1", ANN_LID, "b2", NOW);
    receive(ANN_LID, "A2", { sender_alt: ANN });
    expect(state(ANN_LID)).toMatchObject({ quietUntil: QUIET, owner: { bot: "b2", activeAt: NOW } });
    expect(ids(ANN)).toEqual(["A1", "A2", "P1"]);
    expect(chats.search("n1", "A1")).toHaveLength(1);
  });

  it("keeps every earlier address of the person, and one copy of a message that both chats have", () => {
    const { chats, receive, phone, ids } = setup();
    receive(ANN, "A1", { sender_alt: BEN });
    phone(ANN, "P1");
    phone(ANN_LID, "P1");
    receive(ANN_LID, "A2", { sender_alt: ANN });
    for (const chat of [ANN, BEN, ANN_LID]) expect(ids(chat), chat).toEqual(["A1", "A2", "P1"]);
    const db = new DatabaseSync(chats.file);
    cleanup.push(() => db.close());
    expect(db.prepare("SELECT (SELECT COUNT(*) FROM wa_message) AS stored, (SELECT COUNT(*) FROM wa_message_fts) AS found").get()).toEqual({ stored: 3, found: 3 });
  });

  it("keeps the state of the chat by the old address too", () => {
    const { chats, receive, state } = setup();
    receive(ANN, "A1");
    receive(ANN_LID, "A2", { sender_alt: ANN });
    chats.delivery.setOwner("n1", ANN, "b2", NOW);
    chats.delivery.setWaiting("n1", ANN, true);
    chats.delivery.setThread("n1", ANN, "b2", "t2");
    expect(state(ANN_LID)).toMatchObject({ owner: { bot: "b2" }, waiting: true });
    expect(chats.delivery.thread("n1", ANN_LID, "b2")).toBe("t2");
    expect(chats.delivery.context("n1", ANN, Number.MAX_SAFE_INTEGER, 5)).toHaveLength(2);
    chats.delivery.settle("n1", ANN, Number.MAX_SAFE_INTEGER);
    expect(chats.delivery.dueChats()).toEqual([]);
    expect(chats.delivery.giveAgain("n1", ANN)).toBe(true);
    expect(chats.delivery.dueChats()).toEqual([{ numberId: "n1", chat: ANN_LID }]);
  });

  it("follows edits, deletes, reactions and votes by either address", () => {
    const { chats, receive, ids } = setup();
    receive(ANN, "A1");
    receive(ANN_LID, "A2", { sender_alt: ANN });
    expect(receive(ANN, "A2", { change: "edit", text: "other" }).outcome).toBe("stored");
    expect(chats.messages("n1", ANN_LID).find((message) => message.id === "A2")?.text).toBe("other");
    expect(receive(ANN, "A2", { change: "delete" }).outcome).toBe("stored");
    expect(chats.storeReaction("n1", { chat: ANN, message: "A2", sender: ANN, emoji: "👍", at: NOW } as never)).toBe("discarded");
    expect(chats.storeVote("n1", { chat: ANN, poll: "A2", sender: ANN, options: ["x"], at: NOW } as never)).toBe("discarded");
    expect(ids(ANN)).toEqual(["A1", "A2"]);
  });
});

describe("Keep private", () => {
  it.each([[ANN, ANN_LID], [ANN_LID, ANN]])("by %s counts for the whole chat, and what was stored by the other address goes", (secret, other) => {
    const { chats, hidden, receive } = setup();
    hidden.add(secret);
    expect(receive(other, "A1").outcome).toBe("stored");
    expect(receive(other, "A2", { sender_alt: secret }).outcome).toBe("discarded");
    hidden.clear();
    for (const chat of [ANN, ANN_LID]) expect(chats.messages("n1", chat), chat).toEqual([]);
    expect(chats.search("n1", "words")).toEqual([]);
    receive(other, "A3");
    hidden.add(secret);
    for (const chat of [ANN, ANN_LID]) {
      expect(chats.messages("n1", chat), chat).toEqual([]);
      expect(chats.delivery.due("n1", chat), chat).toEqual([]);
      expect(() => chats.outbox.prepare({ numberId: "n1", chat, id: `S${chat}`, bot: "b1", text: "x", self: SELF }), chat).toThrow();
    }
    expect(chats.delivery.dueChats()).toEqual([]);
  });

  it("erases the joined chat when the change comes by the old address", () => {
    const { chats, receive, ids } = setup();
    receive(ANN, "A1");
    receive(ANN_LID, "A2", { sender_alt: ANN });
    chats.makePrivate("n1", ANN);
    expect(ids(ANN_LID)).toEqual([]);
  });
});

it("joins the chats that were stored apart, once, when the file opens", () => {
  const { chats, open, hidden, start, receive, phone, ids } = setup();
  start("S1");
  phone(ANN_LID, "P1");
  receive(ANN_LID, "A1");
  receive("1@broadcast", "C1", { sender: ANN_LID });
  receive("8001@lid", "B1");
  phone("8001@lid", "P2");
  receive(GROUP, "G1", { sender: ANN_LID, sender_alt: ANN });
  expect(ids(ANN)).toEqual(["S1"]);
  const { file } = chats;
  chats.close();
  const db = new DatabaseSync(file);
  // The file as a version without joined chats left it.
  db.exec(`DROP TABLE wa_address; UPDATE wa_message SET sender_alt = '${ANN}' WHERE id = 'A1'; UPDATE wa_message SET sender_alt = '${BEN}' WHERE id = 'B1'`);
  db.close();
  hidden.add(BEN);
  const again = open();
  expect(again.outbox.chats("n1").sort()).toEqual([GROUP, ANN_LID, "8001@lid", "1@broadcast"].sort());
  expect(again.messages("n1", ANN).map((message) => message.id).sort()).toEqual(["A1", "P1", "S1"]);
  expect(again.delivery.chat("n1", ANN).quietUntil).toBe(QUIET);
  hidden.clear();
  expect(again.messages("n1", "8001@lid")).toEqual([]);
  expect(again.messages("n1", GROUP)).toHaveLength(1);
});

it("does not join people who are not the same, or the people of a group", () => {
  const { chats, receive } = setup();
  receive(ANN, "A1");
  receive(BEN, "B1");
  receive(GROUP, "G1", { sender: ANN_LID, sender_alt: ANN });
  receive(GROUP, "G2", { sender: BEN });
  expect(chats.outbox.chats("n1").sort()).toEqual([GROUP, ANN, BEN].sort());
  expect(chats.chatOf("n1", BEN)).toBe(BEN);
  expect(chats.chatOf("n1", ANN_LID)).toBe(ANN_LID);
  chats.store("n2", { chat: ANN_LID, id: "X1", sender: ANN_LID, sender_alt: ANN, from_me: false, at: NOW, kind: "text", text: "x" }, "live");
  expect(chats.chatOf("n1", ANN)).toBe(ANN);
  chats.removeNumber("n2");
  expect(chats.chatOf("n2", ANN)).toBe(ANN);
});

describe("a copy of a sent message, when one comes", () => {
  it("joins by its id, and starts no quiet period", () => {
    const { chats, start, receive, ids, state } = setup();
    start("S1");
    expect(receive(ANN_LID, "S1", { from_me: true, sender: SELF, text: "sent S1" }).outcome).toBe("duplicate");
    expect(chats.outbox.chats("n1")).toEqual([ANN_LID]);
    expect(ids(ANN)).toEqual(["S1"]);
    expect(state(ANN).quietUntil).toBeUndefined();
  });

  it("does not go into a chat in Keep private, and leaves no copy", () => {
    const { chats, hidden, start, receive } = setup();
    start("S1");
    hidden.add(ANN_LID);
    expect(receive(ANN_LID, "S1", { from_me: true, sender: SELF, text: "sent S1" }).outcome).toBe("discarded");
    hidden.clear();
    expect(chats.messages("n1", ANN)).toEqual([]);
    expect(chats.search("n1", "sent")).toEqual([]);
  });
});
