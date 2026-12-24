import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import type { WaMessage } from "../../shared/whatsapp-wire.ts";
import { isSetApart, WA_NUMBER_MOVES_MS } from "./chat-address.ts";
import { openChatStore } from "./chat-store.ts";

// What bots sent and may do, when two chats of one person become one. WhatsApp gives no copy of a message to the device
// that sent it, so only the last block has such a copy.
const ANN = "1555010001@s.whatsapp.net", ANN_LID = "7001@lid", BEN = "1555010002@s.whatsapp.net", BEN_LID = "7002@lid", SELF = "1555010009@s.whatsapp.net";
const NOW = new Date(2027, 0, 15, 12).getTime();
const QUIET = NOW + 30 * 60_000;

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "seira-wa-outbox-chats-"));
  const hidden = new Set<string>();
  const clock = { now: NOW };
  const open = () => {
    const chats = openChatStore({ dir, now: () => clock.now, keepPrivate: (_number, chat) => hidden.has(chat) });
    cleanup.push(() => { try { chats.close(); } catch {} });
    return chats;
  };
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const chats = open();
  chats.delivery.historyDone("n1");
  const start = (id: string, chat = ANN, dailyLimit = 5) => chats.outbox.prepare({ numberId: "n1", chat, id, bot: "b1", text: `sent ${id}`, self: SELF, dailyLimit });
  const receive = (chat: string, id: string, more: Partial<WaMessage> = {}) => chats.store("n1", { chat, id, sender: chat, from_me: false, at: clock.now, kind: "text", text: `words of ${id}`, ...more }, "live");
  const phone = (chat: string, id: string, more: Partial<WaMessage> = {}) => receive(chat, id, { from_me: true, sender: SELF, ...more });
  const ids = (chat: string) => chats.messages("n1", chat).map((message) => message.id).sort();
  const state = (chat: string) => chats.delivery.chat("n1", chat);
  return { chats, open, hidden, clock, start, receive, phone, ids, state };
}

it("keeps the bot, its messages and the one place in the limit when the person answers by the LID", () => {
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
    expect(chats.outbox.sent("n1", chat, "S1"), chat).toMatchObject({ bot: "b1" });
  }
  expect(chats.delivery.chatOfThread("b1", "t1")).toEqual({ numberId: "n1", chat: ANN_LID });
  expect(chats.outbox.limitReached("n1", ANN_LID, 1)).toBeUndefined();
  expect(start("S2", ANN_LID, 1)).toEqual({ ok: true });
  expect(start("S3", BEN, 1)).toMatchObject({ ok: false, reason: "limit" });
});

it("takes a failed message back after the chats were joined", () => {
  const { chats, start, receive, ids } = setup();
  start("S1");
  receive(ANN_LID, "A1", { sender_alt: ANN });
  expect(chats.outbox.settle("n1", "S1", "failed")).toBe(false);
  expect(ids(ANN_LID)).toEqual(["A1"]);
});

it.each([["the LID", ANN_LID, ANN], ["the phone number", ANN, ANN_LID]])("joins when a message of the phone in the chat of %s names both addresses, before the person wrote", (_name, chat, alt) => {
  const { chats, start, phone, ids, state } = setup();
  start("S1");
  phone(chat, "P1", { chat_alt: alt });
  expect(chats.outbox.chats("n1")).toEqual([ANN_LID]);
  for (const one of [ANN, ANN_LID]) {
    expect(state(one).quietUntil, one).toBe(QUIET);
    expect(ids(one), one).toEqual(["P1", "S1"]);
  }
});

it("lets the other address of the number itself say nothing about the chat", () => {
  const { chats, phone } = setup();
  phone(ANN, "P1", { sender_alt: "7009@lid" });
  expect(chats.outbox.chats("n1")).toEqual([ANN]);
  // The chat with itself.
  phone(SELF, "P2", { sender_alt: "7009@lid" });
  expect(chats.chatOf("n1", SELF)).toBe("7009@lid");
});

it("keeps what limits a bot: the longer quiet period, the wait, the newest owner and the message that was given again", () => {
  const { chats, start, receive, phone, state } = setup();
  phone(ANN_LID, "P1");
  chats.delivery.setWaiting("n1", ANN_LID, true);
  chats.delivery.setOwner("n1", ANN_LID, "b2", NOW - 5);
  start("S1");
  receive(ANN, "A1");
  chats.delivery.setOwner("n1", ANN, "b1", NOW);
  expect(chats.delivery.giveAgain("n1", ANN)).toBe(true);
  receive(ANN_LID, "R1", { sender_alt: ANN, kind: "system", text: undefined });
  expect(state(ANN)).toMatchObject({ quietUntil: QUIET, waiting: true, owner: { bot: "b1", activeAt: NOW } });
  // Two bots cannot pass the same message back and forth, also not after the chat got another address.
  expect(chats.delivery.giveAgain("n1", ANN_LID)).toBe(false);
  receive(ANN_LID, "A2");
  expect(chats.delivery.giveAgain("n1", ANN)).toBe(true);
});

it.each([true, false])("keeps the bot of a message that both chats have, and one search row (bot first: %s)", (botFirst) => {
  const { chats, start, receive, ids } = setup();
  const typed = () => receive(ANN_LID, "S1", { from_me: true, sender: SELF, text: "sent S1", kind: "text" });
  if (!botFirst) typed();
  start("S1");
  if (botFirst) {
    // A copy that was stored under the other address before the store knew whose chat it is.
    const db = new DatabaseSync(chats.file);
    db.exec(`INSERT INTO wa_chat (number_id, chat_jid, kind) VALUES ('n1', '${ANN_LID}', 'direct')`);
    db.exec(`INSERT INTO wa_message (number_id, chat_jid, id, sender, from_me, at, kind, text, source) VALUES ('n1', '${ANN_LID}', 'S1', '${SELF}', 1, ${NOW}, 'text', 'sent S1', 'live')`);
    db.close();
  }
  receive(ANN_LID, "A1", { sender_alt: ANN });
  expect(ids(ANN)).toEqual(["A1", "S1"]);
  expect(chats.messages("n1", ANN).find((message) => message.id === "S1")).toMatchObject({ by: "b1" });
  expect(chats.outbox.sent("n1", ANN, "S1")).toMatchObject({ bot: "b1" });
  expect(chats.search("n1", "sent")).toHaveLength(1);
});

describe("Keep private", () => {
  it.each([[ANN, ANN_LID], [ANN_LID, ANN]])("by %s counts for the whole chat, and takes away what bots sent to the other address", (secret, other) => {
    const { chats, hidden, start, phone } = setup();
    hidden.add(secret);
    expect(start("S1", other)).toEqual({ ok: true });
    expect(phone(other, "P1", { chat_alt: secret }).outcome).toBe("discarded");
    expect(chats.search("n1", "sent")).toEqual([]);
    for (const chat of [ANN, ANN_LID]) {
      expect(chats.outbox.sent("n1", chat, "S1"), chat).toBeUndefined();
      expect(() => chats.outbox.prepare({ numberId: "n1", chat, id: `S${chat}`, bot: "b1", text: "x", self: SELF }), chat).toThrow();
    }
    hidden.clear();
    for (const chat of [ANN, ANN_LID]) expect(chats.messages("n1", chat), chat).toEqual([]);
  });
});

describe("a phone number that goes to another person", () => {
  it("gives the new person nothing of the earlier one: no words, bot, conversation or quiet period", () => {
    const { chats, start, receive, phone, clock, state } = setup();
    receive(ANN_LID, "A1", { sender_alt: ANN });
    start("S1", ANN);
    phone(ANN_LID, "P1");
    chats.delivery.setOwner("n1", ANN, "b1", NOW);
    chats.delivery.setThread("n1", ANN, "b1", "t1");
    clock.now += 60 * 24 * 60 * 60_000;
    receive(BEN_LID, "B1", { sender_alt: ANN });
    receive(ANN, "B2");
    expect(chats.chatOf("n1", ANN)).toBe(BEN_LID);
    expect(chats.messages("n1", ANN).map((message) => message.id)).toEqual(["B1", "B2"]);
    expect(state(BEN_LID).owner).toBeUndefined();
    expect(state(BEN_LID).quietUntil).toBeUndefined();
    expect(chats.outbox.sent("n1", ANN, "S1")).toBeUndefined();
    expect(chats.delivery.chatOfThread("b1", "t1")).toEqual({ numberId: "n1", chat: ANN_LID });
    expect(chats.outbox.sent("n1", ANN_LID, "S1")).toMatchObject({ bot: "b1" });
    expect(chats.chatsOf("n1", ANN).sort()).toEqual([ANN_LID, BEN_LID]);
    expect(chats.chatsOf("n1", BEN_LID)).toEqual([BEN_LID]);
  });

  it.each([["with an owner", true], ["without one", false]])("sets a chat apart that a bot began long ago and nobody answered, %s", (_name, owned) => {
    const { chats, start, receive, clock } = setup();
    start("S1");
    if (owned) chats.delivery.setOwner("n1", ANN, "b1", NOW);
    chats.delivery.setThread("n1", ANN, "b1", "t1");
    clock.now += WA_NUMBER_MOVES_MS + 1;
    receive(BEN_LID, "B1", { sender_alt: ANN });
    expect(chats.messages("n1", ANN).map((message) => message.id)).toEqual(["B1"]);
    const old = chats.delivery.chatOfThread("b1", "t1")!.chat;
    expect(isSetApart(old)).toBe(true);
    expect(chats.outbox.sent("n1", old, "S1")).toMatchObject({ bot: "b1" });
    for (const chat of [ANN, BEN_LID]) expect(isSetApart(chat), chat).toBe(false);
  });

  it("does the same for chats that an earlier version stored", () => {
    const { chats, open, receive, start, clock } = setup();
    receive(ANN, "A1");
    start("S1");
    receive(BEN_LID, "B1", { at: NOW + WA_NUMBER_MOVES_MS + 1 });
    const { file } = chats;
    chats.close();
    const db = new DatabaseSync(file);
    db.exec(`DROP TABLE wa_address; UPDATE wa_message SET sender_alt = '${ANN}' WHERE id = 'B1'`);
    db.close();
    clock.now += WA_NUMBER_MOVES_MS + 1;
    const again = open();
    expect(again.messages("n1", ANN).map((message) => message.id)).toEqual(["B1"]);
    expect(again.outbox.sent("n1", ANN, "S1")).toBeUndefined();
  });
});

describe("a copy of a sent message, when one comes", () => {
  it("joins by its id, and starts no quiet period", () => {
    const { chats, start, phone, ids, state } = setup();
    start("S1");
    expect(phone(ANN_LID, "S1", { text: "sent S1" }).outcome).toBe("duplicate");
    expect(chats.outbox.chats("n1")).toEqual([ANN_LID]);
    expect(ids(ANN)).toEqual(["S1"]);
    expect(state(ANN).quietUntil).toBeUndefined();
  });

  it("does not go into a chat in Keep private, and leaves no copy", () => {
    const { chats, hidden, start, phone } = setup();
    start("S1");
    hidden.add(ANN_LID);
    expect(phone(ANN_LID, "S1", { text: "sent S1" }).outcome).toBe("discarded");
    hidden.clear();
    expect(chats.messages("n1", ANN)).toEqual([]);
    expect(chats.search("n1", "sent")).toEqual([]);
  });
});
