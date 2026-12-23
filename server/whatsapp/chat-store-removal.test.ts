import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import type { WaMessage } from "../../shared/whatsapp-wire.ts";
import { type ChatStore, HISTORY_BATCH_MESSAGES, openChatStore } from "./chat-store.ts";
import { importHistory } from "./history-import.ts";

const chat = "1555010001@s.whatsapp.net";
const group = "120363000000000001@g.us";
const channel = "120363000000000009@newsletter";
const shared = "a".repeat(64);
const own = "b".repeat(64);
const choice = "c".repeat(64);

const folders: string[] = [];
const stores: ChatStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) store.close();
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function open(): ChatStore {
  const folder = mkdtempSync(join(tmpdir(), "seira-wa-removal-"));
  folders.push(folder);
  const store = openChatStore({ dir: join(folder, "wa") });
  stores.push(store);
  return store;
}

const msg = (overrides: Partial<WaMessage> = {}): WaMessage => ({ chat, id: "M1", sender: chat, from_me: false, at: 1_000, kind: "text", text: "pineapple", ...overrides });
const file = (sha256: string) => ({ mime: "image/png", size: 3, sha256, ref: "handle" });

/** Puts at least one row of the number in every table. */
function fill(store: ChatStore, number: string, text = "pineapple"): void {
  store.store(number, msg({ text }), "live");
  store.store(number, msg({ id: "M2", kind: "image", text: undefined, media: file(shared) }), "live");
  store.storeReaction(number, { chat, message: "M1", sender: chat, emoji: "\u{1F44D}", at: 2_000 });
  store.storeVote(number, { chat, poll: "M1", voter: chat, options: [choice], at: 2_000 });
  store.upsertGroup(number, { chat: group, kind: "group", title: "Fruit", members: [{ member: chat, role: "member" }] });
  const raw = new DatabaseSync(store.file);
  try {
    raw.prepare("INSERT INTO wa_contact (number_id, jid, name) VALUES (?, ?, ?)").run(number, chat, "Example");
  } finally {
    raw.close();
  }
}

/** The number of rows that a number has, in every table with a `number_id`. */
function rowsPerTable(store: ChatStore, number: string): Record<string, number> {
  const raw = new DatabaseSync(store.file, { readOnly: true });
  try {
    const tables = (raw.prepare("SELECT m.name FROM sqlite_master m JOIN pragma_table_info(m.name) c WHERE m.type = 'table' AND c.name = 'number_id'").all() as { name: string }[]).map((row) => row.name);
    return Object.fromEntries(tables.map((table) => [table, Number(raw.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE number_id = ?`).get(number)!.n)]));
  } finally {
    raw.close();
  }
}

function searchRows(store: ChatStore): number {
  const raw = new DatabaseSync(store.file, { readOnly: true });
  try {
    return Number(raw.prepare("SELECT COUNT(*) AS n FROM wa_message_fts").get()!.n);
  } finally {
    raw.close();
  }
}

describe("removal of a number from the store (AC-43)", () => {
  it("deletes its rows from every table and from the search, and keeps those of another number", () => {
    const store = open();
    fill(store, "n1");
    fill(store, "n2");
    const kept = rowsPerTable(store, "n2");
    expect(Object.keys(kept)).toHaveLength(7);
    for (const rows of Object.values(rowsPerTable(store, "n1"))) expect(rows).toBeGreaterThan(0);

    store.removeNumber("n1");

    for (const rows of Object.values(rowsPerTable(store, "n1"))) expect(rows).toBe(0);
    expect(rowsPerTable(store, "n2")).toEqual(kept);
    expect(searchRows(store)).toBe(1);
    expect(store.search("n2", "pineapple")).toHaveLength(1);
    expect(store.messages("n2", chat)).toHaveLength(2);
  });

  it("also deletes the rows of a table that another part of the server added after the store was opened", () => {
    const store = open();
    const raw = new DatabaseSync(store.file);
    raw.exec(`CREATE TABLE "other ""table" (key TEXT, number_id TEXT); CREATE TABLE wa_plain (id TEXT);
      INSERT INTO "other ""table" VALUES ('a', 'n1'), ('b', 'n2'); INSERT INTO wa_plain VALUES ('n1')`);
    try {
      store.removeNumber("n1");
      expect(raw.prepare('SELECT key FROM "other ""table"').all().map((row) => row.key)).toEqual(["b"]);
      expect(raw.prepare("SELECT id FROM wa_plain").all()).toHaveLength(1);
    } finally {
      raw.close();
    }
  });

  it("names the files that no number uses any more, and not a file of another number", () => {
    const store = open();
    fill(store, "n1");
    store.store("n1", msg({ id: "M3", media: file(own) }), "live");
    store.store("n1", msg({ id: "M4", media: file(own) }), "live");
    fill(store, "n2");
    expect(store.removeNumber("n1")).toEqual({ droppedMedia: [own] });
    expect(store.usesMedia(shared)).toBe(true);
    expect(store.removeNumber("n1")).toEqual({ droppedMedia: [] });
    expect(store.removeNumber("n2")).toEqual({ droppedMedia: [shared] });
  });

  it("removes nothing when one of the deletions fails", () => {
    const store = open();
    fill(store, "n1");
    const before = rowsPerTable(store, "n1");
    const raw = new DatabaseSync(store.file);
    raw.exec("CREATE TRIGGER stuck BEFORE DELETE ON wa_log BEGIN SELECT RAISE(ABORT, 'stuck'); END");
    raw.close();
    expect(() => store.removeNumber("n1")).toThrow("stuck");
    expect(rowsPerTable(store, "n1")).toEqual(before);
    expect(store.search("n1", "pineapple")).toHaveLength(1);
    expect(store.store("n1", msg({ id: "M9" }), "live").outcome).toBe("stored");
  });

  it("leaves no word of a removed number in the files of the store", () => {
    const store = open();
    fill(store, "n1", "zebrafish");
    fill(store, "n2");
    const bytes = () => [store.file, `${store.file}-wal`].filter(existsSync).map((path) => readFileSync(path, "latin1")).join("");
    expect(bytes()).toContain("zebrafish");
    store.removeNumber("n1");
    expect(bytes()).not.toContain("zebrafish");
    // The index stores a word in parts, so its end alone would show it too.
    expect(bytes()).not.toContain("ebrafish");
    expect(bytes()).toContain("pineapple");
  });

  it("writes nothing for a removed number, also when an import still runs", async () => {
    const store = open();
    const history = Array.from({ length: HISTORY_BATCH_MESSAGES + 1 }, (_, index) => msg({ id: `H${index}` }));
    await importHistory(store, "n1", history, { yieldToLoop: async () => { store.removeNumber("n1"); } });

    expect(store.store("n1", msg(), "live")).toEqual({ outcome: "discarded", droppedMedia: [] });
    expect(store.storeReaction("n1", { chat, message: "M1", sender: chat, emoji: "x", at: 1 })).toBe("discarded");
    expect(store.storeVote("n1", { chat, poll: "M1", voter: chat, options: [choice], at: 1 })).toBe("discarded");
    expect(store.upsertGroup("n1", { chat: group, kind: "community", title: "Fruit" })).toEqual({ droppedMedia: [] });
    expect(store.storeNewsletter("n1", { chat: channel, title: "Fruit" }).outcome).toBe("discarded");
    expect(store.makePrivate("n1", chat)).toEqual({ droppedMedia: [] });
    for (const rows of Object.values(rowsPerTable(store, "n1"))) expect(rows).toBe(0);
    expect(store.store("n2", msg(), "live").outcome).toBe("stored");
  });
});
