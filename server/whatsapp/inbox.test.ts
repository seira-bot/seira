import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { WaMessage } from "../../shared/whatsapp-wire.ts";
import { isSetApart, WA_NUMBER_MOVES_MS } from "./chat-address.ts";
import { openChatStore } from "./chat-store.ts";
import { WA_QUIET_MS } from "./delivery-state.ts";
import { createWhatsAppInbox } from "./inbox.ts";
import type { WaNumber } from "./numbers-config.ts";
import { WA_OWNER_ACTIVE_MS } from "./router.ts";

const ANN = "1555010001@s.whatsapp.net";
const ANN_LID = "900000000000001@lid";
const BEN = "1555010002@s.whatsapp.net";
const CLEO_LID = "900000000000003@lid";
const SELF = "1555010009@s.whatsapp.net";
const SELF_LID = "900000000000009@lid";
const GROUP = "120363000000000001@g.us";
const GROUP2 = "120363000000000002@g.us";
const SQUARE = "120363000000000008@g.us";
const NEWS = "120363000000000009@newsletter";
const NOW = 1_800_000_000_000;

const cleanup: (() => void)[] = [];
afterEach(() => { for (const run of cleanup.splice(0).reverse()) run(); });

function setup(over: Partial<WaNumber> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "seira-wa-inbox-"));
  const clock = { now: NOW };
  const number: WaNumber = { id: "n1", holders: [{ id: "b1", kind: "bot", role: "answers", scope: "all" }], rules: [], groups: "mentioned", privateChats: [], dailyLimit: 30, ...over };
  const store = openChatStore({ dir: join(dir, "wa"), now: () => clock.now, keepPrivate: (id, chat) => id === number.id && number.privateChats.includes(chat) });
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }), () => store.close());
  const inbox = createWhatsAppInbox({ chats: store, number: (id) => (id === number.id ? number : undefined), departments: () => new Map([["Sales", new Set(["b2"])]]), now: () => clock.now });
  let made = 0;
  const say = (chat: string, more: Partial<WaMessage> = {}, source: "live" | "history" = "live") => {
    made += 1;
    store.store("n1", { chat, id: `M${made}`, sender: chat, from_me: false, at: NOW - 60_000 + made, kind: "text", text: `words ${made}`, ...more }, source);
  };
  const list = (filter: Parameters<typeof inbox.list>[1] = "all", limit = 50) => inbox.list("n1", filter, limit)!;
  const open = (at = 0, limit = 50) => inbox.read("n1", list().chats[at]!.id, limit)!;
  return { store, inbox, number, clock, say, list, open };
}

describe("the list", () => {
  it("has the newest chat first, by the end of the phone number, with its last message", () => {
    const { say, list } = setup();
    say(ANN);
    say(BEN, { text: "x".repeat(500) });
    expect(list()).toMatchObject({ more: false, chats: [{ kind: "direct", phoneEnd: "0002", unread: 1, waiting: false, private: false }, { phoneEnd: "0001", last: { side: "in", text: "words 1" } }] });
    expect(list().chats[0]!.last!.text).toHaveLength(200);
  });

  it("gives no phone number and no address, also not in an id", () => {
    const { say, list, open } = setup({ privateChats: [BEN] });
    say(ANN);
    say(BEN);
    say(GROUP, { sender: ANN_LID, sender_alt: ANN });
    const all = JSON.stringify([list(), open(0), open(1), open(2)]);
    expect(all).not.toMatch(/155501|@s\.whatsapp|@lid|@g\.us|9000000|1203630/);
    for (const { id } of list().chats) expect(id).toMatch(/^c_[0-9a-f]{20}$/);
  });

  it("comes in pages, and says when there is more", () => {
    const { say, list } = setup();
    for (let i = 10; i < 15; i += 1) say(`15550100${i}@s.whatsapp.net`);
    expect(list("all", 2)).toMatchObject({ more: true, chats: [{ phoneEnd: "0014" }, { phoneEnd: "0013" }] });
    expect(list("all", 5)).toMatchObject({ more: false });
    expect(list("all", 5).chats).toHaveLength(5);
  });

  it("finds the chats of a chip also when they are not on the first page", () => {
    const { store, say, list } = setup();
    say(ANN);
    say(NEWS);
    store.upsertGroup("n1", { chat: GROUP, kind: "group", title: "Buyers" });
    say(GROUP, { sender: ANN });
    for (let i = 10; i < 15; i += 1) say(`15550100${i}@s.whatsapp.net`);
    store.delivery.setWaiting("n1", ANN, true);
    expect(list("waiting", 1)).toMatchObject({ more: false, chats: [{ phoneEnd: "0001", waiting: true }] });
    expect(list("groups", 1)).toMatchObject({ more: false, chats: [{ kind: "group", title: "Buyers" }] });
    expect(list("channels", 1)).toMatchObject({ more: false, chats: [{ kind: "channel" }] });
  });

  it("counts a community as one row and gives all of its groups with it", () => {
    const { store, say, list } = setup();
    store.upsertGroup("n1", { chat: SQUARE, kind: "community", title: "Square" });
    store.upsertGroup("n1", { chat: GROUP, kind: "group", title: "Stalls", parent: SQUARE });
    store.upsertGroup("n1", { chat: GROUP2, kind: "announcement", title: "News", parent: SQUARE });
    say(GROUP, { sender: ANN });
    say(ANN);
    say(GROUP2, { sender: ANN });
    const page = list("all", 1);
    expect(page.more).toBe(true);
    expect(page.chats.map(({ kind, title, community }) => [kind, title, community?.name])).toEqual([["group", "News", "Square"], ["group", "Stalls", "Square"]]);
    expect(new Set(page.chats.map(({ community }) => community!.id)).size).toBe(1);
    expect(list().chats).toHaveLength(3);
  });

  it("leaves out a group in which nothing was said, and is empty for a number without chats", () => {
    const { store, inbox, list } = setup();
    store.upsertGroup("n1", { chat: GROUP, kind: "group", title: "Quiet" });
    expect(list()).toEqual({ chats: [], more: false });
    expect(inbox.list("other", "all", 50)).toBeUndefined();
  });
});

describe("a chat in Keep private", () => {
  it.each([["its address", ANN_LID], ["the phone number of the person", ANN]])("gives no text, no bot and no count by %s", (_name, address) => {
    const { store, number, inbox, say, list, open } = setup();
    say(ANN_LID, { sender: ANN_LID, sender_alt: ANN, text: "secret" });
    store.delivery.setOwner("n1", ANN_LID, "b1", NOW);
    say(ANN_LID, { id: "PHONE", sender: SELF, from_me: true, at: NOW, text: "secret too" });
    say(ANN_LID, { sender: ANN_LID, sender_alt: ANN, text: "secret" });
    store.delivery.setWaiting("n1", ANN_LID, true);
    expect(list().chats[0]).toMatchObject({ private: false, bot: "b1", unread: 1, waiting: true, quietUntil: NOW + WA_QUIET_MS });
    expect(store.inbox.messages("n1", ANN_LID, 50)).toHaveLength(3);
    // Before the stored messages are removed too.
    number.privateChats = [address];
    expect(list().chats).toEqual([{ id: expect.any(String), kind: "direct", phoneEnd: "0001", at: expect.any(Number), unread: 0, waiting: false, private: true }]);
    expect(open()).toMatchObject({ chat: { private: true }, messages: [], more: false, seen: 0 });
    expect(JSON.stringify([list(), open()])).not.toContain("secret");
    expect(store.inbox.messages("n1", ANN_LID, 50)).toEqual([]);
    expect(list("waiting").chats).toEqual([]);
    expect(inbox.read("n1", list().chats[0]!.id, 50)!.chat).not.toHaveProperty("last");
  });
});

describe("who has the chat", () => {
  it("is the bot that has it, while it was active and may still answer", () => {
    const { store, number, clock, say, list } = setup();
    say(ANN);
    expect(list().chats[0]).not.toHaveProperty("bot");
    store.delivery.setOwner("n1", ANN, "b1", NOW);
    expect(list().chats[0]!.bot).toBe("b1");
    number.holders = [{ id: "b1", kind: "bot", role: "read", scope: "all" }];
    expect(list().chats[0]).not.toHaveProperty("bot");
    number.holders = [{ id: "b1", kind: "bot", role: "answers", scope: "all" }];
    clock.now = NOW + WA_OWNER_ACTIVE_MS;
    expect(list().chats[0]).not.toHaveProperty("bot");
  });

  it("is a bot of a department that handles the number", () => {
    const { store, say, list } = setup({ holders: [{ id: "Sales", kind: "department", role: "answers", scope: "all", pick: "free", members: ["b2"] }] });
    say(ANN);
    store.delivery.setOwner("n1", ANN, "b2", NOW);
    expect(list().chats[0]!.bot).toBe("b2");
  });

  it("says until when bots are quiet, and nothing after that", () => {
    const { clock, say, list, open } = setup();
    say(ANN, { sender: SELF, from_me: true, at: NOW });
    expect(list().chats[0]!.quietUntil).toBe(NOW + WA_QUIET_MS);
    expect(open().chat.quietUntil).toBe(NOW + WA_QUIET_MS);
    clock.now = NOW + WA_QUIET_MS;
    expect(list().chats[0]).not.toHaveProperty("quietUntil");
  });
});

describe("what is unread", () => {
  it("is what came since the person opened the chat", () => {
    const { inbox, say, list, open } = setup();
    say(ANN, {}, "history");
    expect(list().chats[0]!.unread).toBe(0);
    say(ANN);
    say(ANN, { kind: "call", text: undefined });
    const { seen, chat } = open();
    expect(chat.unread).toBe(2);
    // One that comes while the person reads stays unread.
    say(ANN);
    expect(inbox.see("n1", chat.id, seen)).toBe(true);
    expect(list().chats[0]!.unread).toBe(1);
    expect(inbox.see("n1", "c_00000000000000000000", seen)).toBe(false);
    expect(inbox.see("other", chat.id, seen)).toBe(false);
  });

  it("ends when the person writes from the phone, and not when a bot answers", () => {
    const { store, say, list } = setup();
    say(ANN);
    store.outbox.prepare({ numberId: "n1", chat: ANN, id: "BOT", bot: "b1", text: "An answer", self: SELF });
    say(ANN, { id: "BOT", sender: SELF, from_me: true, at: NOW });
    expect(list().chats[0]).toMatchObject({ unread: 1, last: { side: "out", bot: "b1" } });
    say(BEN);
    say(ANN, { sender: SELF, from_me: true, at: NOW + 1 });
    expect(list().chats.map(({ phoneEnd, unread }) => [phoneEnd, unread])).toEqual([["0001", 0], ["0002", 1]]);
  });

  it("does not count a message that is deleted or past its time", () => {
    const { clock, say, list } = setup();
    say(ANN, { id: "GONE" });
    say(ANN, { expires_at: NOW + 1_000 });
    expect(list().chats[0]!.unread).toBe(2);
    say(ANN, { id: "GONE", change: "delete" });
    expect(list().chats[0]!.unread).toBe(1);
    clock.now = NOW + 1_000;
    expect(list().chats[0]!.unread).toBe(0);
  });

  it("ends for a message that came late and is not among the newest ones", () => {
    const { inbox, say, list, open } = setup();
    for (let i = 0; i < 3; i += 1) say(ANN, {}, "history");
    say(ANN, { at: NOW - 900_000 });
    const { chat, messages, seen } = open(0, 2);
    expect(chat.unread).toBe(1);
    expect(messages.map(({ text }) => text)).toEqual(["words 2", "words 3"]);
    inbox.see("n1", chat.id, seen);
    expect(list().chats[0]!.unread).toBe(0);
  });

  it("stays with the messages when two chats of one person become one", () => {
    const { say, list } = setup();
    say(ANN);
    say(ANN_LID, { sender: ANN_LID, sender_alt: ANN });
    expect(list().chats).toMatchObject([{ phoneEnd: "0001", unread: 2 }]);
  });
});

describe("the message from which the phone is asked for older ones", () => {
  it("is the oldest one that has its own time and that the phone knows", () => {
    const { store, number, say, open } = setup();
    const oldest = () => store.inbox.oldest("n1", ANN)?.id;
    expect(oldest()).toBeUndefined();
    say(ANN, { id: "CALL", at: NOW - 90, kind: "call", text: undefined });
    expect(oldest()).toBeUndefined();
    expect(open()).not.toHaveProperty("older");
    say(ANN, { id: "GONE", at: NOW - 80, change: "delete" });
    expect(oldest()).toBe("GONE");
    say(ANN, { id: "EDITED", at: NOW - 70, change: "edit" });
    say(ANN, { id: "A1", at: NOW - 60 });
    say(ANN, { id: "A2", at: NOW - 50 });
    expect(oldest()).toBe("A1");
    say(ANN, { id: "OLD", at: NOW - 100, change: "delete" }, "history");
    expect(store.inbox.oldest("n1", ANN)).toMatchObject({ id: "OLD", at: NOW - 100, fromMe: false });
    expect(open().older).toBe(true);
    number.privateChats = [ANN];
    expect(oldest()).toBeUndefined();
    expect(open()).not.toHaveProperty("older");
  });

  it("does not count a live message as one that the phone sent for it", () => {
    const { store, say } = setup();
    say(ANN, { id: "A1", at: NOW });
    expect(store.inbox.lastFromHistory("n1", ANN)).toBe(0);
    store.store("n1", { chat: ANN, id: "O1", sender: ANN, from_me: false, at: NOW - 90, kind: "call" }, "history");
    const last = store.inbox.lastFromHistory("n1", ANN);
    expect(last).toBeGreaterThan(0);
    say(ANN, { id: "A2", at: NOW });
    expect(store.inbox.lastFromHistory("n1", ANN)).toBe(last);
  });

  it("is not one that is past its time, and not one of a chat whose person nobody knows", () => {
    const { store, say, clock } = setup();
    say(ANN, { id: "A1", at: NOW - 60, expires_at: NOW + 10 });
    say(ANN, { id: "A2", at: NOW - 50 });
    expect(store.inbox.oldest("n1", ANN)?.id).toBe("A1");
    clock.now += 20;
    expect(store.inbox.oldest("n1", ANN)?.id).toBe("A2");
    clock.now += WA_NUMBER_MOVES_MS + 1;
    say(CLEO_LID, { id: "C1", at: clock.now, sender: CLEO_LID, sender_alt: ANN });
    const apart = store.inbox.chats("n1").map(({ chat }) => chat).filter(isSetApart);
    expect(apart).toHaveLength(1);
    expect(store.inbox.messages("n1", apart[0]!, 50)).not.toEqual([]);
    expect(store.inbox.oldest("n1", apart[0]!)).toBeUndefined();
    expect(store.inbox.oldest("n1", ANN)?.id).toBe("C1");
  });

  it("is there for a group and not for a channel", () => {
    const { store, say } = setup();
    say(GROUP, { sender: ANN });
    say(NEWS);
    expect(store.inbox.oldest("n1", GROUP)).toBeDefined();
    expect(store.inbox.oldest("n1", NEWS)).toBeUndefined();
  });
});

describe("the messages of a chat", () => {
  it("are the newest ones, oldest first, in pages", () => {
    const { say, open } = setup();
    for (let i = 0; i < 5; i += 1) say(ANN);
    expect(open(0, 2)).toMatchObject({ more: true, messages: [{ text: "words 4" }, { text: "words 5" }] });
    expect(open(0, 5).more).toBe(false);
    expect(open(0, 5).messages.map(({ text }) => text)).toEqual(["words 1", "words 2", "words 3", "words 4", "words 5"]);
  });

  it("keep two messages apart that have one id", () => {
    const { say, open } = setup();
    say(GROUP, { id: "SAME", sender: ANN });
    say(GROUP, { id: "SAME", sender: BEN });
    expect(new Set(open().messages.map(({ id }) => id)).size).toBe(2);
  });

  it("say who wrote and whom the text names", () => {
    const { store, say, open } = setup();
    store.delivery.numberSeen("n1");
    store.delivery.setOwnAddresses("n1", ["1555010009:4@s.whatsapp.net", SELF_LID]);
    // Ann's chat tells which phone number her LID has.
    say(ANN_LID, { sender: ANN_LID, sender_alt: ANN, at: NOW - 90_000 });
    say(GROUP, { sender: ANN_LID });
    say(GROUP, { sender: BEN, text: "@900000000000009 @900000000000001 @900000000000003", mentions: [SELF_LID, ANN_LID, CLEO_LID] });
    say(GROUP, { sender: CLEO_LID });
    const [ann, ben, cleo] = open().messages;
    expect([ann!.phoneEnd, ben!.phoneEnd, cleo!.phoneEnd]).toEqual(["0001", "0002", undefined]);
    expect(ben!.mentions).toEqual([{ digits: "900000000000009", own: true }, { digits: "900000000000001", phoneEnd: "0001" }, { digits: "900000000000003" }]);
  });

  it("give no digits of a person that the text does not name", () => {
    const { say, list, open } = setup();
    say(GROUP, { sender: ANN, text: "hello all", mentions: [BEN, ANN] });
    expect(JSON.stringify([list(), open()])).not.toContain("155501");
    expect(open().messages[0]).not.toHaveProperty("mentions");
    say(GROUP, { sender: ANN, text: `${"x".repeat(300)} @1555010002`, mentions: [BEN] });
    expect(JSON.stringify(list())).not.toContain("155501");
    expect(open().messages[1]!.mentions).toEqual([{ digits: "1555010002", phoneEnd: "0002" }]);
  });

  it("end at their time", () => {
    const { clock, say, open } = setup();
    say(ANN);
    say(ANN, { expires_at: NOW + 1_000 });
    expect(open().messages).toHaveLength(2);
    clock.now = NOW + 1_000;
    expect(open().messages.map(({ text }) => text)).toEqual(["words 1"]);
  });

  it("say what a message is that has no text", () => {
    const { say, open } = setup();
    say(ANN, { id: "GONE" });
    say(ANN, { id: "GONE", change: "delete" });
    say(ANN, { kind: "image", text: undefined });
    say(ANN, { kind: "document", text: undefined, media: { mime: "application/pdf", size: 3, name: "list.pdf" } });
    say(ANN, { kind: "call", text: undefined });
    say(ANN, { kind: "unsupported", text: undefined });
    say(ANN, { kind: "system", text: undefined });
    const { messages } = open();
    expect(messages.map(({ kind, deleted, viewOnce, file }) => ({ kind, deleted, viewOnce, file }))).toEqual([
      { kind: "text", deleted: true }, { kind: "image", viewOnce: true }, { kind: "document", file: { name: "list.pdf" } }, { kind: "call" }, { kind: "unsupported" },
    ]);
    expect(messages[0]).not.toHaveProperty("text");
  });

  it("name a file as its download does", () => {
    const { say, open } = setup();
    for (const name of ["holiday\u202Egpj.exe", "../folder/photo.jpg", "\u202E"]) {
      say(ANN, { kind: "document", text: undefined, media: { mime: "application/pdf", size: 3, name } });
    }
    expect(open().messages.map(({ file }) => file)).toEqual([{ name: "holidaygpj.exe" }, { name: "photo.jpg" }, {}]);
  });

  it("are not there for a chat or a number that does not exist", () => {
    const { inbox, say } = setup();
    say(ANN);
    expect(inbox.read("n1", "c_00000000000000000000", 50)).toBeUndefined();
    expect(inbox.read("other", "c_00000000000000000000", 50)).toBeUndefined();
  });
});
