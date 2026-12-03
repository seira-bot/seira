import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import type { WaMessage } from "../../shared/whatsapp-wire.ts";
import { type ChatStore, isStatusUpdate, openChatStore } from "./chat-store.ts";

const number = "n1";
const person = "1555010001@s.whatsapp.net";
const group = "120363000000000001@g.us";
const community = "120363000000000002@g.us";

const folders: string[] = [];
const stores: ChatStore[] = [];

afterEach(() => {
  for (const store of stores.splice(0)) {
    try {
      store.close();
    } catch {}
  }
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "seira-wa-store-"));
  folders.push(dir);
  return dir;
}

function open(options: { keepPrivate?: (numberId: string, chat: string) => boolean } = {}) {
  const dir = join(tempDir(), "wa");
  const store = openChatStore({ dir, ...options });
  stores.push(store);
  return { store, dir };
}

function msg(overrides: Partial<WaMessage> = {}): WaMessage {
  return { chat: person, id: "M1", sender: person, from_me: false, at: 1_700_000_000_000, kind: "text", text: "hello there", ...overrides };
}

const posix = process.platform !== "win32";

describe("file modes (AC-46)", () => {
  it.skipIf(!posix)("sets 600 on chats.db and 700 on wa/ and wa/media/", () => {
    const { store, dir } = open();
    expect(statSync(store.file).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(store.mediaDir).mode & 0o777).toBe(0o700);
  });

  it.skipIf(!posix)("repairs files and folders that already exist with open modes", () => {
    const dir = join(tempDir(), "wa");
    mkdirSync(join(dir, "media"), { recursive: true, mode: 0o755 });
    chmodSync(dir, 0o755);
    chmodSync(join(dir, "media"), 0o755);
    const file = join(dir, "chats.db");
    closeSync(openSync(file, "a", 0o666));
    chmodSync(file, 0o666);
    const store = openChatStore({ dir });
    stores.push(store);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "media")).mode & 0o777).toBe(0o700);
  });
});

describe("storing a message", () => {
  it("stores a message and finds it again by its words", () => {
    const { store } = open();
    expect(store.store(number, msg(), "live")).toEqual({ outcome: "stored", droppedMedia: [] });
    expect(store.messages(number, person).map((m) => [m.id, m.text, m.source, m.fromMe])).toEqual([["M1", "hello there", "live", false]]);
    expect(store.search(number, "there").map((m) => m.id)).toEqual(["M1"]);
    expect(store.search("n2", "there")).toEqual([]);
  });

  it("does not store a resent message twice", () => {
    const { store } = open();
    store.store(number, msg(), "live");
    expect(store.store(number, msg(), "live").outcome).toBe("duplicate");
    expect(store.messages(number, person)).toHaveLength(1);
  });

  it("treats the same id from another sender as another message", () => {
    const { store } = open();
    store.store(number, msg({ chat: group, sender: "a@s.whatsapp.net" }), "live");
    expect(store.store(number, msg({ chat: group, sender: "b@s.whatsapp.net" }), "live").outcome).toBe("stored");
    expect(store.messages(number, group)).toHaveLength(2);
  });

  it("keeps the newest time as the last time of the chat", () => {
    const { store } = open();
    store.store(number, msg({ id: "A", at: 2000 }), "live");
    store.store(number, msg({ id: "B", at: 1000 }), "history");
    expect(store.chat(number, person)?.lastAt).toBe(2000);
    expect(store.messages(number, person).find((m) => m.id === "B")?.source).toBe("history");
  });

  it("rolls back the whole message when a write fails", () => {
    const { store } = open();
    const bad = msg({ at: Number.NaN });
    expect(() => store.store(number, bad, "live")).toThrow();
    expect(store.messages(number, person)).toEqual([]);
    expect(store.search(number, "hello")).toEqual([]);
  });
});

describe("Keep private (AC-31)", () => {
  it("stores only the chat row and last time of a chat in Keep private", () => {
    const { store, dir } = open({ keepPrivate: (_n, chat) => chat === person });
    const result = store.store(number, msg({ text: "secret words", media: { mime: "image/png", size: 10, sha256: "a".repeat(64) } }), "live");
    expect(result).toEqual({ outcome: "discarded", droppedMedia: [] });
    expect(store.chat(number, person)).toMatchObject({ kind: "direct", lastAt: 1_700_000_000_000 });
    expect(store.messages(number, person)).toEqual([]);
    expect(store.search(number, "secret")).toEqual([]);

    const raw = new DatabaseSync(join(dir, "chats.db"), { readOnly: true });
    try {
      expect(raw.prepare("SELECT COUNT(*) AS n FROM wa_message").get()).toEqual({ n: 0 });
      expect(raw.prepare("SELECT COUNT(*) AS n FROM wa_reaction").get()).toEqual({ n: 0 });
      expect(raw.prepare("SELECT COUNT(*) AS n FROM wa_vote").get()).toEqual({ n: 0 });
    } finally {
      raw.close();
    }
  });

  it("stores no member list for a chat in Keep private", () => {
    const { store, dir } = open({ keepPrivate: (_n, chat) => chat === group });
    store.upsertGroup(number, { chat: group, kind: "group", title: "Team", members: [{ member: "a@s.whatsapp.net", role: "admin" }] });
    const raw = new DatabaseSync(join(dir, "chats.db"), { readOnly: true });
    try {
      expect(raw.prepare("SELECT COUNT(*) AS n FROM wa_member").get()).toEqual({ n: 0 });
    } finally {
      raw.close();
    }
  });
});

describe("edit and delete for everyone (AC-34)", () => {
  it("replaces the text of an edit and finds the new words only", () => {
    const { store } = open();
    store.store(number, msg(), "live");
    expect(store.store(number, msg({ change: "edit", text: "better words" }), "live").outcome).toBe("stored");
    const [row] = store.messages(number, person);
    expect(row).toMatchObject({ text: "better words", edited: true });
    expect(store.search(number, "hello")).toEqual([]);
    expect(store.search(number, "better")).toHaveLength(1);
  });

  it("erases text and media and keeps a deleted stub", () => {
    const { store } = open();
    const media = { mime: "image/png", size: 10, sha256: "b".repeat(64) };
    store.store(number, msg({ media, quoted: "Q1" }), "live");
    const result = store.store(number, msg({ change: "delete", text: undefined }), "live");
    expect(result).toEqual({ outcome: "stored", droppedMedia: ["b".repeat(64)] });
    const [row] = store.messages(number, person);
    expect(row).toMatchObject({ id: "M1", deleted: true, text: null, quoted: null, expiresAt: null });
    expect(store.search(number, "hello")).toEqual([]);
  });

  it("keeps media that another message still uses", () => {
    const { store } = open();
    const media = { mime: "image/png", size: 10, sha256: "c".repeat(64) };
    store.store(number, msg({ id: "A", media }), "live");
    store.store(number, msg({ id: "B", media }), "live");
    expect(store.store(number, msg({ id: "A", change: "delete", text: undefined }), "live").droppedMedia).toEqual([]);
  });

  it("does not bring text back after a delete: an edit or a late copy changes nothing", () => {
    const { store } = open();
    store.store(number, msg(), "live");
    store.store(number, msg({ change: "delete", text: undefined }), "live");
    expect(store.store(number, msg({ change: "edit", text: "again" }), "live").outcome).toBe("duplicate");
    expect(store.store(number, msg(), "history").outcome).toBe("duplicate");
    expect(store.messages(number, person)[0]).toMatchObject({ deleted: true, text: null });
  });

  it("keeps a stub when the delete arrives before the message", () => {
    const { store } = open();
    expect(store.store(number, msg({ change: "delete", text: undefined }), "live").outcome).toBe("stored");
    expect(store.store(number, msg(), "history").outcome).toBe("duplicate");
    expect(store.messages(number, person)).toHaveLength(1);
    expect(store.messages(number, person)[0]).toMatchObject({ deleted: true, text: null });
  });

  it("lets a group admin delete the message of another sender", () => {
    const { store } = open();
    store.store(number, msg({ chat: group, sender: "a@s.whatsapp.net" }), "live");
    store.store(number, msg({ chat: group, sender: "admin@s.whatsapp.net", change: "delete", text: undefined }), "live");
    expect(store.messages(number, group)[0]).toMatchObject({ sender: "a@s.whatsapp.net", deleted: true, text: null });
  });
});

describe("communities (AC-36)", () => {
  it("stores a community as the parent of its groups", () => {
    const { store } = open();
    store.upsertGroup(number, { chat: community, kind: "community", title: "Hood" });
    store.upsertGroup(number, { chat: group, kind: "group", title: "Team", parent: community, memberCount: 3 });
    expect(store.chat(number, community)).toMatchObject({ kind: "community", title: "Hood", parent: null });
    expect(store.chat(number, group)).toMatchObject({ kind: "group", title: "Team", parent: community });
  });

  it("stores no message of the community itself", () => {
    const { store } = open();
    store.upsertGroup(number, { chat: community, kind: "community" });
    expect(store.store(number, msg({ chat: community }), "live").outcome).toBe("discarded");
    expect(store.messages(number, community)).toEqual([]);
  });

  it("keeps details that a later group event leaves out", () => {
    const { store } = open();
    store.upsertGroup(number, { chat: group, kind: "group", title: "Team", parent: community });
    store.upsertGroup(number, { chat: group, kind: "group", memberCount: 5 });
    expect(store.chat(number, group)).toMatchObject({ title: "Team", parent: community });
  });
});

describe("status updates (AC-40)", () => {
  it("writes no status update and no chat row for it", () => {
    const { store, dir } = open();
    expect(isStatusUpdate("status@broadcast")).toBe(true);
    expect(store.store(number, msg({ chat: "status@broadcast", sender: person }), "live").outcome).toBe("discarded");
    expect(store.chat(number, "status@broadcast")).toBeUndefined();
    const raw = new DatabaseSync(join(dir, "chats.db"), { readOnly: true });
    try {
      expect(raw.prepare("SELECT COUNT(*) AS n FROM wa_message").get()).toEqual({ n: 0 });
      expect(raw.prepare("SELECT COUNT(*) AS n FROM wa_chat").get()).toEqual({ n: 0 });
    } finally {
      raw.close();
    }
  });
});

describe("the log", () => {
  it("holds no message text, no name and no address", () => {
    const { store, dir } = open({ keepPrivate: (_n, chat) => chat === group });
    store.store(number, msg({ text: "needle words" }), "live");
    store.store(number, msg({ id: "M2", chat: group, text: "needle private" }), "live");
    store.store(number, msg({ change: "edit", text: "needle edit" }), "live");
    store.store(number, msg({ change: "delete", text: undefined }), "live");
    store.upsertGroup(number, { chat: group, kind: "group", title: "needle title" });
    const raw = new DatabaseSync(join(dir, "chats.db"), { readOnly: true });
    try {
      const rows = raw.prepare("SELECT * FROM wa_log").all();
      expect(rows.length).toBeGreaterThan(0);
      const text = JSON.stringify(rows);
      expect(text).not.toContain("needle");
      expect(text).not.toContain("1555010001");
      expect(text).not.toContain("g.us");
    } finally {
      raw.close();
    }
  });
});
