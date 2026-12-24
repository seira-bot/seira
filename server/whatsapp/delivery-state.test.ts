import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import type { WaMessage } from "../../shared/whatsapp-wire.ts";
import { openChatStore, type ChatStore } from "./chat-store.ts";
import { WA_QUIET_MS } from "./delivery-state.ts";

const NOW = 1_800_000_000_000;
const ANN = "1555010001@s.whatsapp.net", ANN_LID = "2555010001@lid", SELF = "1555010009@s.whatsapp.net";
const cleanup: (() => void)[] = [];
afterEach(() => { for (const run of cleanup.splice(0).reverse()) run(); });

function setup() {
  const root = mkdtempSync(join(tmpdir(), "seira-wa-delivery-"));
  const dir = join(root, "wa"), clock = { now: NOW }, hidden = new Set<string>();
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const open = (): ChatStore => {
    const chats = openChatStore({ dir, now: () => clock.now, keepPrivate: (_number, chat) => hidden.has(chat) });
    cleanup.push(() => { try { chats.close(); } catch {} });
    return chats;
  };
  return { chats: open(), open, dir, clock, hidden };
}
const msg = (id: string, more: Partial<WaMessage> = {}): WaMessage => ({ chat: ANN, id, sender: ANN, from_me: false, at: NOW - 1_000, kind: "text", text: id, ...more });
const ids = (chats: ChatStore) => chats.delivery.due("n1", ANN).map((row) => row.message.id);

describe("messages that no bot has got", () => {
  it("are due from the moment they are stored until they are settled, also over a restart", () => {
    const { chats, open } = setup();
    for (const id of ["A", "B", "C"]) chats.store("n1", msg(id), "live");
    chats.close();
    const again = open();
    expect(ids(again)).toEqual(["A", "B", "C"]);
    again.delivery.settle(again.delivery.due("n1", ANN).slice(0, 2));
    expect(ids(again)).toEqual(["C"]);
    expect(again.delivery.dueChats()).toEqual([{ numberId: "n1", chat: ANN }]);
    // A message that WhatsApp sends once more does not become due again.
    again.store("n1", msg("A"), "live");
    expect(ids(again)).toEqual(["C"]);
  });

  it("are only live messages of other people", () => {
    const { chats } = setup();
    chats.store("n1", msg("mine", { from_me: true, sender: SELF }), "live");
    chats.store("n1", msg("old"), "history");
    chats.store("n1", msg("unknown", { change: "edit", text: "better" }), "live");
    chats.store("n1", msg("old", { change: "edit", text: "better" }), "live");
    expect(chats.delivery.dueChats()).toEqual([]);
  });

  it("are not due and in no context after a deletion, after they expire, and in a chat in Keep private", () => {
    const { chats, clock, hidden } = setup();
    chats.store("n1", msg("gone"), "live");
    chats.store("n1", msg("short", { expires_at: NOW + 10 }), "live");
    chats.store("n1", msg("stays"), "live");
    chats.store("n1", msg("gone", { text: undefined, change: "delete" }), "live");
    const last = 1_000_000;
    expect(ids(chats)).toEqual(["short", "stays"]);
    clock.now += 11;
    expect(ids(chats)).toEqual(["stays"]);
    expect(chats.delivery.context("n1", ANN, last, 30).map((line) => line.text)).toEqual(["stays"]);
    hidden.add(ANN);
    expect(ids(chats)).toEqual([]);
    expect(chats.delivery.dueChats()).toEqual([]);
    expect(chats.delivery.context("n1", ANN, last, 30)).toEqual([]);
  });

  it("come after the notice of a message that was unreadable, and take its place", () => {
    const { chats } = setup();
    const notice = msg("A", { kind: "unsupported", text: undefined, at: NOW - 3_000 });
    chats.store("n1", notice, "live");
    chats.store("n1", msg("B"), "live");
    const both = chats.delivery.due("n1", ANN);
    const last = both[1]!.seq;
    chats.delivery.settle(both);
    expect(chats.store("n1", msg("A", { at: NOW - 3_000 }), "live").outcome).toBe("stored");
    const due = chats.delivery.due("n1", ANN);
    expect(due.map(({ message }) => message.text)).toEqual(["A"]);
    // A bot remembers the last message that it got by this number.
    expect(due[0]!.seq).toBeGreaterThan(last);
    expect(chats.messages("n1", ANN).map(({ id, kind }) => [id, kind])).toEqual([["A", "text"], ["B", "text"]]);
    chats.delivery.settle(due);
    expect(chats.store("n1", notice, "live").outcome).toBe("duplicate");
    expect(ids(chats)).toEqual([]);
  });

  it("take the place of a due notice also when they come with the history", () => {
    const { chats } = setup();
    const notice = msg("A", { kind: "unsupported", text: undefined });
    chats.store("n1", notice, "live");
    expect(chats.store("n1", msg("A"), "history").outcome).toBe("stored");
    expect(chats.delivery.due("n1", ANN).map(({ message }) => message.text)).toEqual(["A"]);
    // A bot had the notice of this one already, so the old message starts nothing.
    chats.store("n1", { ...notice, id: "B" }, "live");
    chats.delivery.settle(chats.delivery.due("n1", ANN).slice(0, 2));
    expect(chats.store("n1", msg("B"), "history").outcome).toBe("stored");
    expect(ids(chats)).toEqual([]);
  });

  it("do not come back after they were deleted, and a photo without a text is no notice", () => {
    const { chats } = setup();
    chats.store("n1", msg("A", { kind: "unsupported", text: undefined }), "live");
    chats.store("n1", msg("A", { kind: "unsupported", text: undefined, change: "delete" }), "live");
    expect(chats.store("n1", msg("A"), "live").outcome).toBe("duplicate");
    const photo = msg("P", { kind: "image", text: undefined });
    chats.store("n1", photo, "live");
    chats.delivery.settle(chats.delivery.due("n1", ANN));
    expect(chats.store("n1", photo, "live").outcome).toBe("duplicate");
    expect(ids(chats)).toEqual([]);
    expect(chats.messages("n1", ANN).map(({ id, text }) => [id, text])).toEqual([["A", null], ["P", null]]);
  });

  it("have a context that ends with them and is limited", () => {
    const { chats } = setup();
    for (let at = 0; at < 5; at += 1) chats.store("n1", msg(`M${at}`, { at: NOW - 100 + at }), "live");
    const due = chats.delivery.due("n1", ANN);
    expect(chats.delivery.context("n1", ANN, due[3]!.seq, 2).map((line) => line.text)).toEqual(["M2", "M3"]);
  });
});

describe("the quiet period", () => {
  it("runs 30 minutes from the last message of the person's own phone, and only starts for words", () => {
    expect(WA_QUIET_MS).toBe(30 * 60_000);
    const { chats } = setup();
    chats.store("n1", msg("A"), "live");
    const quiet = () => chats.delivery.chat("n1", ANN).quietUntil;
    for (const [id, more] of [["S", { kind: "system" }], ["C", { kind: "call" }]] as const) chats.store("n1", msg(id, { from_me: true, sender: SELF, ...more }), "live");
    chats.store("n1", msg("H", { from_me: true, sender: SELF }), "history");
    expect(quiet()).toBeUndefined();
    chats.delivery.setWaiting("n1", ANN, true);
    chats.store("n1", msg("X", { from_me: true, sender: SELF, at: NOW - 60_000 }), "live");
    expect(chats.delivery.chat("n1", ANN)).toMatchObject({ quietUntil: NOW - 60_000 + WA_QUIET_MS, waiting: false });
    // An older message that arrives later does not make it shorter.
    chats.store("n1", msg("Y", { from_me: true, sender: SELF, at: NOW - 600_000 }), "live");
    expect(quiet()).toBe(NOW - 60_000 + WA_QUIET_MS);
    chats.store("n1", msg("Z", { from_me: true, sender: SELF, at: NOW + 9_000_000 }), "live");
    expect(quiet()).toBe(NOW + WA_QUIET_MS);
    expect(chats.delivery.endQuiet("n1", ANN)).toBe(true);
    expect(quiet()).toBeUndefined();
    expect(chats.delivery.endQuiet("n1", "nobody@lid")).toBe(false);
    expect(chats.delivery.endQuiet("n2", ANN)).toBe(false);
  });
});

describe("what it knows of a chat", () => {
  it("keeps the owner, the conversation per bot and the last turn-taker per number", () => {
    const { chats, open } = setup();
    chats.store("n1", msg("A", { sender_alt: ANN_LID }), "live");
    chats.delivery.setOwner("n1", ANN, "b1", NOW);
    chats.delivery.setThread("n1", ANN, "b1", "t1");
    chats.delivery.setLastPicked("n1", "sales", "b1");
    chats.close();
    const { delivery } = open();
    expect(delivery.chat("n1", ANN)).toMatchObject({ owner: { bot: "b1", activeAt: NOW }, otherAddresses: [ANN, ANN_LID] });
    expect([delivery.thread("n1", ANN, "b1"), delivery.thread("n1", ANN, "b2"), delivery.thread("n2", ANN, "b1")]).toEqual(["t1", undefined, undefined]);
    expect([...delivery.lastPicked("n1")]).toEqual([["sales", "b1"]]);
    expect(delivery.lastPicked("n2").size).toBe(0);
  });

  it("keeps the addresses of each number itself over a restart, and forgets them with the number", () => {
    const { chats, open } = setup();
    chats.delivery.numberSeen("n1");
    expect(chats.delivery.ownAddresses("n1")).toBeUndefined();
    chats.delivery.setOwnAddresses("n1", [SELF]);
    chats.close();
    const again = open();
    expect([again.delivery.ownAddresses("n1"), again.delivery.ownAddresses("n2")]).toEqual([[SELF], undefined]);
    again.removeNumber("n1");
    expect(again.delivery.ownAddresses("n1")).toBeUndefined();
  });

  it("adds nothing for a removed number, also when a turn of it ends late", () => {
    const { chats, dir } = setup();
    chats.store("n1", msg("A"), "live");
    chats.removeNumber("n1");
    const { delivery } = chats;
    delivery.numberSeen("n1");
    delivery.setOwnAddresses("n1", [SELF]);
    delivery.setThread("n1", ANN, "b1", "t1");
    delivery.setLastPicked("n1", "sales", "b1");
    delivery.historyDone("n1");
    chats.close();
    const raw = new DatabaseSync(join(dir, "chats.db"), { readOnly: true });
    for (const table of ["wa_thread", "wa_pick", "wa_number", "wa_chat"]) expect(raw.prepare(`SELECT * FROM ${table}`).all(), table).toEqual([]);
    raw.close();
  });

  it("opens a store that an earlier version made, where no stored message is due", () => {
    const { chats, open, dir } = setup();
    chats.store("n1", msg("A"), "live");
    chats.close();
    const raw = new DatabaseSync(join(dir, "chats.db"));
    raw.exec("DROP INDEX wa_message_due; ALTER TABLE wa_message DROP COLUMN due; DROP TABLE wa_thread; DROP TABLE wa_pick; DROP TABLE wa_number; CREATE TABLE wa_number (number_id TEXT NOT NULL PRIMARY KEY, first_seen INTEGER NOT NULL, history_done INTEGER NOT NULL DEFAULT 0)");
    for (const column of ["is_new", "owner_bot", "owner_at", "quiet_until", "waiting"]) raw.exec(`ALTER TABLE wa_chat DROP COLUMN ${column}`);
    raw.close();
    const again = open();
    expect(again.messages("n1", ANN)).toHaveLength(1);
    expect(again.delivery.dueChats()).toEqual([]);
    again.store("n1", msg("B"), "live");
    expect(ids(again)).toEqual(["B"]);
    again.delivery.numberSeen("n1");
    again.delivery.setOwnAddresses("n1", [SELF]);
    expect(again.delivery.ownAddresses("n1")).toEqual([SELF]);
  });

  it("names a number in every table, so that the removal of a number finds all its rows", () => {
    const { chats, dir } = setup();
    chats.close();
    const raw = new DatabaseSync(join(dir, "chats.db"), { readOnly: true });
    const tables = (raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'wa\\_%' ESCAPE '\\'").all() as { name: string }[]).map((row) => row.name);
    expect(tables).toEqual(expect.arrayContaining(["wa_thread", "wa_pick", "wa_number"]));
    for (const table of ["wa_thread", "wa_pick", "wa_number"]) expect((raw.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((row) => row.name)).toContain("number_id");
    raw.close();
  });
});
