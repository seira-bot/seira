import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import type { WaMessage } from "../../shared/whatsapp-wire.ts";
import { openChatStore } from "./chat-store.ts";

const ANN = "1555010001@s.whatsapp.net", ANN_LID = "7001@lid", SELF = "1555010009@s.whatsapp.net", GROUP = "120363000000000001@g.us";
const NOW = new Date(2027, 0, 15, 12).getTime();
const HOUR = 60 * 60_000;

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const run of cleanup.splice(0).reverse()) run();
});

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "seira-wa-outbox-"));
  const clock = { now: NOW };
  const hidden = new Set<string>();
  const chats = openChatStore({ dir, now: () => clock.now, keepPrivate: (_number, chat) => hidden.has(chat) });
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }), () => chats.close());
  chats.delivery.historyDone("n1");
  const prepare = (id: string, chat = ANN, more: { dailyLimit?: number; expiresInMs?: number } = {}) => chats.outbox.prepare({ numberId: "n1", chat, id, bot: "b1", text: `sent ${id}`, self: SELF, ...more });
  const back = (id: string, chat = ANN, more: Partial<WaMessage> = {}, source: "live" | "history" = "live") =>
    chats.store("n1", { chat, id, sender: SELF, from_me: true, at: clock.now, kind: "text", text: `sent ${id}`, ...more }, source).outcome;
  const receive = (chat: string, id: string, more: Partial<WaMessage> = {}) => chats.store("n1", { chat, id, sender: chat, from_me: false, at: clock.now, kind: "text", text: `words of ${id}`, ...more }, "live");
  const quiet = (chat = ANN) => chats.delivery.chat("n1", chat).quietUntil;
  return { chats, clock, hidden, prepare, back, receive, quiet };
}

it("gives only a message of a bot in a chat that is not private, for Unsend", () => {
  const { chats, prepare, back, receive, hidden } = setup();
  prepare("S1");
  back("P1");
  receive(ANN, "A1");
  expect(chats.outbox.sent("n1", ANN, "S1")).toEqual({ bot: "b1", at: NOW });
  for (const id of ["P1", "A1"]) expect(chats.outbox.sent("n1", ANN, id), id).toBeUndefined();
  hidden.add(ANN);
  expect(chats.outbox.sent("n1", ANN, "S1")).toBeUndefined();
});

describe("a message that comes back from WhatsApp", () => {
  it("is known before the send ends, and starts no quiet period", () => {
    const { chats, prepare, back, quiet } = setup();
    expect(prepare("S1")).toEqual({ ok: true });
    expect(back("S1")).toBe("duplicate");
    expect(quiet()).toBeUndefined();
    expect(chats.messages("n1", ANN)).toMatchObject([{ id: "S1", by: "b1" }]);
    expect(back("P1")).toBe("stored");
    expect(quiet()).toBe(NOW + HOUR / 2);
    expect(chats.messages("n1", ANN).find((message) => message.id === "P1")).not.toHaveProperty("by");
  });

  it("wins over a result that says it failed", () => {
    const { chats, prepare, back } = setup();
    prepare("S1");
    back("S1");
    expect(chats.outbox.settle("n1", "S1", "failed")).toBe(true);
    expect(chats.messages("n1", ANN)).toHaveLength(1);
  });

  it("is still that of the bot when it comes after a failure", () => {
    const { chats, prepare, back, quiet } = setup();
    prepare("S1");
    expect(chats.outbox.settle("n1", "S1", "failed")).toBe(false);
    expect(chats.messages("n1", ANN)).toEqual([]);
    expect(back("S1")).toBe("stored");
    expect(chats.messages("n1", ANN)).toMatchObject([{ by: "b1" }]);
    expect(quiet()).toBeUndefined();
  });

  it("does not take the message of another person with the same id for its own", () => {
    const { chats, prepare, receive } = setup();
    prepare("S1");
    receive(ANN, "S1");
    expect(chats.delivery.due("n1", ANN)).toHaveLength(1);
    expect(chats.outbox.settle("n1", "S1", "failed")).toBe(false);
    expect(chats.messages("n1", ANN)).toMatchObject([{ fromMe: false }]);
  });

  it("learns that it disappears", () => {
    const { chats, clock, prepare, back } = setup();
    prepare("S1");
    back("S1", ANN, { expires_at: NOW + HOUR });
    clock.now = NOW + HOUR + 1;
    expect(chats.messages("n1", ANN)).toEqual([]);
    clock.now = NOW;
    prepare("S2", ANN, { expiresInMs: HOUR });
    expect(chats.messages("n1", ANN).find((message) => message.id === "S2")?.expiresAt).toBe(NOW + HOUR);
  });
});

describe("a chat that WhatsApp names by the other address of the person", () => {
  it("moves there when a bot started it, with its owner and its place in the limit", () => {
    const { chats, prepare, back, quiet } = setup();
    prepare("S1", ANN, { dailyLimit: 1 });
    chats.delivery.setOwner("n1", ANN, "b1", NOW);
    expect(back("S1", ANN_LID)).toBe("duplicate");
    expect(chats.outbox.chats("n1")).toEqual([ANN_LID]);
    expect(chats.messages("n1", ANN_LID)).toMatchObject([{ id: "S1", by: "b1" }]);
    expect(chats.delivery.chat("n1", ANN_LID)).toMatchObject({ owner: { bot: "b1" }, isNew: true });
    expect(quiet(ANN_LID)).toBeUndefined();
    expect(chats.outbox.chatOf("n1", ANN)).toBe(ANN_LID);
    expect(prepare("S2", "1555010003@s.whatsapp.net", { dailyLimit: 1 })).toMatchObject({ ok: false, reason: "limit" });
  });

  it("does not go into a chat in Keep private, and leaves no copy", () => {
    const { chats, hidden, prepare, back } = setup();
    prepare("S1", ANN, { dailyLimit: 5 });
    hidden.add(ANN_LID);
    expect(back("S1", ANN_LID)).toBe("discarded");
    expect(chats.search("n1", "sent")).toEqual([]);
    hidden.clear();
    expect([...chats.messages("n1", ANN), ...chats.messages("n1", ANN_LID)]).toEqual([]);
  });

  it("is found by either address once the person wrote", () => {
    const { chats, receive } = setup();
    receive(ANN_LID, "A1", { sender_alt: ANN });
    expect(chats.outbox.chatOf("n1", ANN)).toBe(ANN_LID);
    receive(GROUP, "G1", { sender: "1555010004@s.whatsapp.net" });
    expect(chats.outbox.chatOf("n1", "1555010004@s.whatsapp.net")).toBeUndefined();
  });
});

describe("the limit", () => {
  it("counts one chat once, for each number", () => {
    const { chats, prepare } = setup();
    expect(prepare("S1", ANN, { dailyLimit: 1 })).toEqual({ ok: true });
    chats.outbox.settle("n1", "S1", "failed");
    expect(prepare("S2", ANN, { dailyLimit: 1 })).toEqual({ ok: true });
    expect(prepare("S3", "2@lid", { dailyLimit: 1 })).toEqual({ ok: false, reason: "limit", againAt: new Date(2027, 0, 16).getTime() });
    expect(chats.messages("n1", "2@lid")).toEqual([]);
    expect(chats.outbox.prepare({ numberId: "n2", chat: "2@lid", id: "S4", bot: "b1", text: "x", self: SELF, dailyLimit: 1 })).toEqual({ ok: true });
  });
});

it("stores nothing for a removed number or a chat in Keep private", () => {
  const { chats, hidden, prepare } = setup();
  hidden.add(ANN);
  expect(() => prepare("S1")).toThrow();
  expect(chats.outbox.settle("n1", "S1", "sent")).toBe(false);
  hidden.clear();
  prepare("S2");
  chats.removeNumber("n1");
  expect(prepare("S3")).toEqual({ ok: false, reason: "gone" });
  const db = new DatabaseSync(chats.file);
  cleanup.push(() => db.close());
  for (const table of ["wa_sent", "wa_start", "wa_message", "wa_log"]) expect(db.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE number_id = 'n1'`).get(), table).toEqual({ n: 0 });
});
