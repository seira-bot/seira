import { chmodSync, closeSync, mkdirSync, mkdtempSync, openSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { WaMessage, WaPollVote, WaReaction } from "../../shared/whatsapp-wire.ts";
import { type ChatStore, HISTORY_BATCH_MESSAGES, isStatusUpdate, openChatStore } from "./chat-store.ts";

const number = "n1";
const person = "1555010001@s.whatsapp.net";
const group = "120363000000000001@g.us";
const community = "120363000000000002@g.us";
const ann = "1555010002@s.whatsapp.net";
const annLid = "2555010002@lid";
const ben = "1555010003@s.whatsapp.net";

const folders: string[] = [];
const stores: ChatStore[] = [];

afterEach(() => {
  vi.unstubAllEnvs();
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

function open(options: { keepPrivate?: (numberId: string, chat: string) => boolean; now?: () => number } = {}) {
  const dir = join(tempDir(), "wa");
  const store = openChatStore({ dir, ...options });
  stores.push(store);
  return { store, dir };
}

function msg(overrides: Partial<WaMessage> = {}): WaMessage {
  return { chat: person, id: "M1", sender: person, from_me: false, at: 1_700_000_000_000, kind: "text", text: "hello there", ...overrides };
}

const posix = process.platform !== "win32";

/** Counts the rows of one table, with a second read-only connection. */
function count(dir: string, table: string): number {
  const raw = new DatabaseSync(join(dir, "chats.db"), { readOnly: true });
  try {
    return Number((raw.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
  } finally {
    raw.close();
  }
}

const thumb = "\u{1F44D}";
const rice = "a".repeat(64);
const noodles = "b".repeat(64);

function react(overrides: Partial<WaReaction> = {}): WaReaction {
  return { chat: person, message: "M1", sender: person, emoji: thumb, at: 2_000, ...overrides };
}

function vote(overrides: Partial<WaPollVote> = {}): WaPollVote {
  return { chat: person, poll: "M1", voter: person, options: [rice], at: 2_000, ...overrides };
}

function addReactionAndVote(store: ChatStore, chat: string): void {
  expect(store.storeReaction(number, react({ chat }))).toBe("stored");
  expect(store.storeVote(number, vote({ chat }))).toBe("stored");
}

/** Every row of one table, with a second read-only connection. */
function rowsOf(dir: string, table: string): Record<string, unknown>[] {
  const raw = new DatabaseSync(join(dir, "chats.db"), { readOnly: true });
  try {
    return raw.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map((row) => ({ ...row }));
  } finally {
    raw.close();
  }
}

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

  it.skipIf(!posix)("repairs the files that SQLite keeps beside the database, which a stop can leave there", () => {
    const { dir, store } = open();
    store.store(number, msg({}), "live");
    const beside = [`${store.file}-wal`, `${store.file}-shm`];
    for (const file of beside) chmodSync(file, 0o666);
    stores.push(openChatStore({ dir }));
    for (const file of beside) expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it.skipIf(!posix)("keeps wa/ and wa/media/ owner-only when the data folder setting allows group access", () => {
    vi.stubEnv("SEIRA_DATA_DIR_GROUP_ACCESS", "1");
    const dir = join(tempDir(), "wa");
    mkdirSync(join(dir, "media"), { recursive: true, mode: 0o770 });
    chmodSync(dir, 0o770);
    chmodSync(join(dir, "media"), 0o770);
    const store = openChatStore({ dir });
    stores.push(store);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, "media")).mode & 0o777).toBe(0o700);
    expect(statSync(store.file).mode & 0o777).toBe(0o600);
  });

  it.skipIf(!posix)("makes new folders owner-only when the data folder setting allows group access", () => {
    vi.stubEnv("SEIRA_DATA_DIR_GROUP_ACCESS", "1");
    const { store, dir } = open();
    expect(statSync(dir).mode & 0o7777).toBe(0o700);
    expect(statSync(store.mediaDir).mode & 0o7777).toBe(0o700);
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

describe("the privacy transition (AC-31)", () => {
  const media = (sha256: string) => ({ mime: "image/png", size: 10, sha256 });

  it("removes messages, search rows, reactions, votes and members, and keeps the chat row", () => {
    const { store, dir } = open();
    store.store(number, msg({ chat: group, id: "A", text: "secret words", media: media("a".repeat(64)) }), "live");
    store.store(number, msg({ chat: group, id: "B", change: "delete", text: undefined }), "live");
    store.upsertGroup(number, { chat: group, kind: "group", title: "Team", members: [{ member: "a@s.whatsapp.net", role: "admin" }] });
    addReactionAndVote(store, group);
    expect(count(dir, "wa_message")).toBe(2);
    expect(count(dir, "wa_message_fts")).toBe(1);

    const result = store.makePrivate(number, group);

    expect(result.droppedMedia).toEqual(["a".repeat(64)]);
    for (const table of ["wa_message", "wa_message_fts", "wa_reaction", "wa_vote", "wa_member"]) expect(count(dir, table)).toBe(0);
    expect(store.chat(number, group)).toMatchObject({ kind: "group", title: "Team", lastAt: 1_700_000_000_000 });
    expect(store.search(number, "secret")).toEqual([]);
  });

  it("keeps the media that a chat outside Keep private still uses", () => {
    const { store } = open();
    store.store(number, msg({ chat: group, id: "A", media: media("a".repeat(64)) }), "live");
    store.store(number, msg({ id: "B", media: media("a".repeat(64)) }), "live");
    store.store(number, msg({ chat: group, id: "C", media: media("b".repeat(64)) }), "live");
    expect(store.makePrivate(number, group).droppedMedia).toEqual(["b".repeat(64)]);
    expect(store.messages(number, person)).toHaveLength(1);
  });

  it("changes nothing in another chat or another number", () => {
    const { store } = open();
    store.store(number, msg({ chat: group, text: "mine" }), "live");
    store.store(number, msg({ text: "other chat" }), "live");
    store.store("n2", msg({ chat: group, text: "other number" }), "live");
    store.makePrivate(number, group);
    expect(store.messages(number, person)).toHaveLength(1);
    expect(store.messages("n2", group)).toHaveLength(1);
    expect(store.search("n2", "other")).toHaveLength(1);
  });

  it("returns no content of a chat that is in Keep private, before the transition ran", () => {
    const privateChats = new Set<string>();
    const { store } = open({ keepPrivate: (_n, chat) => privateChats.has(chat) });
    store.store(number, msg({ text: "needle one" }), "live");
    expect(store.search(number, "needle")).toHaveLength(1);
    privateChats.add(person);
    expect(store.messages(number, person)).toEqual([]);
    expect(store.search(number, "needle")).toEqual([]);
  });

  it("fills the limit of a search with chats that are not in Keep private", () => {
    const privateChats = new Set<string>();
    const { store } = open({ keepPrivate: (_n, chat) => privateChats.has(chat) });
    store.store(number, msg({ chat: group, id: "G1", at: 1000, text: "needle old one" }), "live");
    store.store(number, msg({ chat: group, id: "G2", at: 2000, text: "needle old two" }), "live");
    for (const [index, at] of [3000, 4000, 5000].entries()) store.store(number, msg({ id: `P${index}`, at, text: "needle new" }), "live");
    // The newest rows belong to a chat that goes to Keep private. They must not use up the limit.
    privateChats.add(person);
    expect(store.search(number, "needle", 2).map((m) => m.id)).toEqual(["G2", "G1"]);
  });

  it("removes the member list when a later group event has none", () => {
    const privateChats = new Set<string>();
    const { store, dir } = open({ keepPrivate: (_n, chat) => privateChats.has(chat) });
    store.upsertGroup(number, { chat: group, kind: "group", members: [{ member: "a@s.whatsapp.net", role: "member" }] });
    expect(count(dir, "wa_member")).toBe(1);
    privateChats.add(group);
    store.upsertGroup(number, { chat: group, kind: "group", memberCount: 4 });
    expect(count(dir, "wa_member")).toBe(0);
  });

  it("writes only a fixed label to the log", () => {
    const { store, dir } = open();
    store.store(number, msg({ chat: group, text: "needle words" }), "live");
    store.makePrivate(number, group);
    const raw = new DatabaseSync(join(dir, "chats.db"), { readOnly: true });
    try {
      const text = JSON.stringify(raw.prepare("SELECT * FROM wa_log").all());
      expect(text).toContain("private");
      expect(text).not.toContain("needle");
      expect(text).not.toContain("g.us");
    } finally {
      raw.close();
    }
  });
});

describe("a message past expires_at (AC-35)", () => {
  it("is not in messages() and not in search(), before the purge job runs", () => {
    let time = 1_000;
    const { store } = open({ now: () => time });
    store.store(number, msg({ id: "SHORT", text: "needle short", expires_at: 5_000 }), "live");
    store.store(number, msg({ id: "LONG", text: "needle long", expires_at: 9_000 }), "live");
    store.store(number, msg({ id: "NONE", text: "needle none" }), "live");
    expect(store.messages(number, person).map((m) => m.id).sort()).toEqual(["LONG", "NONE", "SHORT"]);

    time = 4_999;
    expect(store.messages(number, person)).toHaveLength(3);
    time = 5_000;
    expect(store.messages(number, person).map((m) => m.id).sort()).toEqual(["LONG", "NONE"]);
    expect(store.search(number, "needle").map((m) => m.id).sort()).toEqual(["LONG", "NONE"]);
    time = 9_000;
    expect(store.messages(number, person).map((m) => m.id)).toEqual(["NONE"]);
    expect(store.search(number, "needle").map((m) => m.id)).toEqual(["NONE"]);
  });
});

describe("the file of a message", () => {
  const media = { mime: "image/jpeg", size: 5, name: "a.jpg", sha256: rice, ref: "handle" };
  const key = { numberId: number, chat: person, id: "M1", sender: person };

  it("is found only for the exact message", () => {
    const { store } = open();
    store.store(number, msg({ kind: "image", media }), "live");
    store.store(number, msg({ id: "M2" }), "live");
    store.store(number, msg({ id: "M3", kind: "image", media: { mime: "image/png", size: 0 } }), "live");
    expect(store.media(key)).toEqual(media);
    expect(store.media({ ...key, id: "M3" })).toEqual({ mime: "image/png", size: 0, name: null, sha256: null, ref: null });
    for (const other of [{ numberId: "n2" }, { chat: group }, { id: "M2" }, { id: "M9" }, { sender: ann }]) {
      expect(store.media({ ...key, ...other })).toBeUndefined();
    }
  });

  it("is looked up through an index, because each cached file is looked up at a start", () => {
    const { dir } = open();
    const raw = new DatabaseSync(join(dir, "chats.db"), { readOnly: true });
    try {
      const plan = raw.prepare("EXPLAIN QUERY PLAN SELECT 1 FROM wa_message WHERE media_sha256 = ? LIMIT 1").all(rice);
      expect(JSON.stringify(plan)).toContain("wa_message_media");
    } finally {
      raw.close();
    }
  });

  it("is hidden when the message expired, is deleted, or is in Keep private", () => {
    let time = 1_000;
    let isPrivate = false;
    const { store } = open({ now: () => time, keepPrivate: () => isPrivate });
    store.store(number, msg({ kind: "image", media, expires_at: 2_000 }), "live");
    store.store(number, msg({ id: "M2", kind: "image", media: { ...media, sha256: noodles } }), "live");
    expect(store.media(key)).toEqual(media);
    time = 2_000;
    expect(store.media(key)).toBeUndefined();
    expect(store.usesMedia(rice)).toBe(true);
    isPrivate = true;
    expect(store.media({ ...key, id: "M2" })).toBeUndefined();
    isPrivate = false;
    expect(store.media({ ...key, id: "M2" })).toBeDefined();
    store.store(number, msg({ id: "M2", change: "delete", text: undefined }), "live");
    expect(store.media({ ...key, id: "M2" })).toBeUndefined();
    expect(store.usesMedia(noodles)).toBe(false);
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

  it("erases the message of the author that the delete names, as for a delete by a group admin", () => {
    const { store } = open();
    store.store(number, msg({ chat: group, sender: "a@s.whatsapp.net" }), "live");
    store.store(number, msg({ chat: group, sender: "a@s.whatsapp.net", change: "delete", text: undefined }), "live");
    expect(store.messages(number, group)).toMatchObject([{ sender: "a@s.whatsapp.net", deleted: true, text: null }]);
  });

  it("does not reach the message of another person with the same id", () => {
    const { store, dir } = open();
    const b = { chat: group, sender: "b@s.whatsapp.net" };
    store.store(number, msg({ chat: group, sender: "a@s.whatsapp.net" }), "live");
    addReactionAndVote(store, group);
    store.store(number, msg({ ...b, change: "delete", text: undefined }), "live");
    const kept = () => store.messages(number, group).find((message) => message.sender === "a@s.whatsapp.net");
    expect(kept()).toMatchObject({ deleted: false, text: "hello there" });
    expect(store.search(number, "hello")).toHaveLength(1);
    expect(count(dir, "wa_reaction")).toBe(1);
    expect(count(dir, "wa_vote")).toBe(1);
    // The delete still holds back a late copy from its own author.
    expect(store.store(number, msg(b), "live").outcome).toBe("duplicate");
  });

  it("does not hold back a later message of another person after a delete for an unknown id", () => {
    const { store } = open();
    store.store(number, msg({ chat: group, sender: "b@s.whatsapp.net", change: "delete", text: undefined }), "live");
    expect(store.store(number, msg({ chat: group, sender: "a@s.whatsapp.net" }), "live").outcome).toBe("stored");
    expect(store.search(number, "hello")).toHaveLength(1);
  });

  it("removes the reactions and votes with the last message of an id", () => {
    let time = 1_000;
    const { store, dir } = open({ now: () => time });
    store.store(number, msg({ chat: group, expires_at: 5_000 }), "live");
    addReactionAndVote(store, group);
    store.store(number, msg({ chat: group, sender: "b@s.whatsapp.net", change: "delete", text: undefined }), "live");
    time = 6_000;
    store.purgeExpired();
    expect(count(dir, "wa_reaction")).toBe(0);
    expect(count(dir, "wa_vote")).toBe(0);
  });

  it.each([
    ["the other person of a direct chat", person, false, true],
    ["the number itself in a direct chat", person, true, true],
    ["the number itself in a group", group, true, true],
    ["a member of a group", group, false, false],
  ])("finds a message by a different address of %s", (_name, chat, from_me, found) => {
    const { store } = open();
    store.store(number, msg({ chat, from_me, sender: "a@s.whatsapp.net" }), "live");
    store.store(number, msg({ chat, from_me, sender: "a@lid", change: "delete", text: undefined }), "live");
    const message = store.messages(number, chat).find((row) => row.sender === "a@s.whatsapp.net");
    expect(message?.deleted).toBe(found);
  });

  it("does not mix up the two sides of a direct chat", () => {
    const { store } = open();
    store.store(number, msg({ from_me: true, sender: "me@s.whatsapp.net" }), "live");
    store.store(number, msg({ change: "delete", text: undefined }), "live");
    expect(store.messages(number, person).find((message) => message.fromMe)?.deleted).toBe(false);
  });

  it.each(["edit", "delete"] as const)("matches the %s of a message with its author", (change) => {
    const { store } = open();
    const media = { mime: "image/png", size: 10, sha256: "d".repeat(64) };
    store.store(number, msg({ chat: group, sender: ann, media }), "live");
    const other = msg({ chat: group, sender: ben, change, text: change === "edit" ? "other words" : undefined });
    expect(store.store(number, other, "live").droppedMedia).toEqual([]);
    expect(store.messages(number, group).find((row) => row.sender === ann)).toMatchObject({ text: "hello there", edited: false, deleted: false });
    expect(store.search(number, "hello")).toHaveLength(1);
  });

  it.each([
    ["an own message", { sender: ann, from_me: true }, { sender: ben, from_me: false }],
    ["the message of another person", { sender: ben, from_me: false }, { sender: ann, from_me: true }],
  ])("keeps %s when somebody else names its id in an edit and a delete", (_whose, original, other) => {
    const { store } = open();
    store.store(number, msg({ chat: group, ...original }), "live");
    store.store(number, msg({ chat: group, ...other, change: "edit", text: "other words" }), "live");
    store.store(number, msg({ chat: group, ...other, change: "delete", text: undefined }), "live");
    const kept = store.messages(number, group).find((row) => row.sender === original.sender);
    expect(kept).toMatchObject({ text: "hello there", edited: false, deleted: false });
  });

  describe("with a copy under each address", () => {
    /** Two copies that nothing links: neither of them names the other address. */
    const twoCopies = () => {
      const { store } = open();
      store.store(number, msg({ chat: group, sender: ann, text: "first copy" }), "live");
      store.store(number, msg({ chat: group, sender: annLid, text: "second copy" }), "live");
      expect(store.messages(number, group)).toHaveLength(2);
      return store;
    };
    const both = { chat: group, sender: ann, sender_alt: annLid };

    it.each([["first", ann], ["second", annLid]])("erases the other copy when the %s one was deleted before", (_which, sender) => {
      const store = twoCopies();
      store.store(number, msg({ chat: group, sender, change: "delete", text: undefined }), "live");
      expect(store.messages(number, group).filter((row) => row.deleted)).toHaveLength(1);
      expect(store.store(number, msg({ ...both, change: "delete", text: undefined }), "live").outcome).toBe("stored");
      for (const row of store.messages(number, group)) expect(row).toMatchObject({ text: null, deleted: true });
      expect(store.search(number, "copy")).toEqual([]);
    });

    it.each([["first", ann], ["second", annLid]])("changes no copy in an edit when the %s one was deleted before", (_which, sender) => {
      const store = twoCopies();
      store.store(number, msg({ chat: group, sender, change: "delete", text: undefined }), "live");
      expect(store.store(number, msg({ ...both, change: "edit", text: "other words" }), "live").outcome).toBe("duplicate");
      expect(store.search(number, "other")).toEqual([]);
    });
  });

  it("knows a late copy from the other address when the delete arrived first", () => {
    const { store } = open();
    store.store(number, msg({ chat: group, sender: ann, sender_alt: annLid, change: "delete", text: undefined }), "live");
    expect(store.store(number, msg({ chat: group, sender: annLid }), "live").outcome).toBe("duplicate");
    expect(store.messages(number, group)).toMatchObject([{ text: null, deleted: true }]);
  });

  it.each([
    ["a phone number", "a LID", { sender: ann }, { sender: annLid, sender_alt: ann }],
    ["a LID", "a phone number", { sender: annLid }, { sender: ann, sender_alt: annLid }],
    ["both", "a LID", { sender: ann, sender_alt: annLid }, { sender: annLid }],
    ["one of the own addresses", "the other", { sender: ann, from_me: true }, { sender: annLid, from_me: true }],
  ])("knows an author with %s in an edit and a delete with %s", (_stored, _changed, original, change) => {
    const { store } = open();
    store.store(number, msg({ chat: group, ...original }), "live");
    expect(store.store(number, msg({ chat: group, ...change }), "history").outcome).toBe("duplicate");
    store.store(number, msg({ chat: group, ...change, change: "edit", text: "better words" }), "live");
    expect(store.messages(number, group)).toMatchObject([{ text: "better words", edited: true }]);
    store.store(number, msg({ chat: group, ...change, change: "delete", text: undefined }), "live");
    expect(store.messages(number, group)).toMatchObject([{ text: null, deleted: true }]);
  });
});

describe("a channel", () => {
  const channel = "120363000000000003@newsletter";
  const post = (overrides: Partial<WaMessage> = {}) => msg({ chat: channel, sender: channel, ...overrides });

  it("stores its details, a post and the newest reaction counts", () => {
    const { store } = open();
    expect(store.storeNewsletter(number, { chat: channel, title: "News" }).outcome).toBe("stored");
    expect(store.storeNewsletter(number, { chat: channel, post: post(), reactions: [{ emoji: "\u{1F44D}", count: 2 }] }).outcome).toBe("stored");
    const more = { chat: channel, post: post(), reactions: [{ emoji: "\u{1F44D}", count: 3 }] };
    expect(store.storeNewsletter(number, more).outcome).toBe("stored");
    expect(store.storeNewsletter(number, more).outcome).toBe("duplicate");
    // A post that arrives without counts says nothing about them.
    expect(store.storeNewsletter(number, { chat: channel, post: post() }).outcome).toBe("duplicate");
    expect(store.chat(number, channel)).toMatchObject({ kind: "newsletter", title: "News" });
    expect(store.messages(number, channel)).toMatchObject([{ text: "hello there", reactions: more.reactions }]);
  });

  it("removes the counts with the post", () => {
    const { store } = open();
    store.storeNewsletter(number, { chat: channel, post: post(), reactions: [{ emoji: "\u{1F44D}", count: 2 }] });
    store.storeNewsletter(number, { chat: channel, post: post({ change: "delete", text: undefined }), reactions: [{ emoji: "\u{1F44D}", count: 2 }] });
    expect(store.messages(number, channel)).toMatchObject([{ deleted: true, reactions: [] }]);
  });

  it("refuses a post of another chat, and keeps no post in Keep private", () => {
    const { store, dir } = open({ keepPrivate: (_number, chat) => chat === channel });
    expect(store.storeNewsletter(number, { chat: channel, post: post(), reactions: [{ emoji: "\u{1F44D}", count: 2 }] }).outcome).toBe("discarded");
    expect(store.storeNewsletter(number, { chat: channel, post: msg() }).outcome).toBe("discarded");
    expect(count(dir, "wa_message")).toBe(0);
  });
});

describe("a store of an earlier version", () => {
  it("gets the new columns and keeps its messages", () => {
    const { store, dir } = open();
    store.store(number, msg(), "live");
    addReactionAndVote(store, person);
    store.close();
    const raw = new DatabaseSync(join(dir, "chats.db"));
    raw.exec("ALTER TABLE wa_message DROP COLUMN sender_alt; ALTER TABLE wa_message DROP COLUMN reactions; ALTER TABLE wa_reaction DROP COLUMN sender_alt; ALTER TABLE wa_vote DROP COLUMN voter_alt");
    raw.close();
    const again = openChatStore({ dir });
    stores.push(again);
    expect(again.messages(number, person)).toMatchObject([{ text: "hello there", reactions: [] }]);
    expect(again.storeReaction(number, react({ sender: annLid, sender_alt: person, at: msg().at + 1 }))).toBe("stored");
    expect(again.storeVote(number, vote({ voter: annLid, voter_alt: person, at: msg().at + 1 }))).toBe("stored");
    for (const table of ["wa_reaction", "wa_vote"]) expect(count(dir, table)).toBe(1);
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

  it("removes what a chat stored before its first group event says that it is a community", () => {
    const { store, dir } = open();
    // The message comes first, so the chat is stored as a plain group.
    store.store(number, msg({ chat: community, id: "A", text: "needle first", media: { mime: "image/png", size: 10, sha256: "d".repeat(64) } }), "live");
    store.store(number, msg({ chat: community, id: "B", text: "needle second" }), "live");
    store.store(number, msg({ chat: group, id: "C", text: "needle kept", media: { mime: "image/png", size: 10, sha256: "e".repeat(64) } }), "live");
    addReactionAndVote(store, community);
    expect(store.chat(number, community)?.kind).toBe("group");
    expect(store.messages(number, community)).toHaveLength(2);

    const result = store.upsertGroup(number, { chat: community, kind: "community", title: "Hood" });

    expect(result.droppedMedia).toEqual(["d".repeat(64)]);
    expect(store.chat(number, community)).toMatchObject({ kind: "community", title: "Hood" });
    expect(store.messages(number, community)).toEqual([]);
    expect(store.search(number, "needle").map((m) => m.id)).toEqual(["C"]);
    expect(count(dir, "wa_message")).toBe(1);
    expect(count(dir, "wa_message_fts")).toBe(1);
    expect(count(dir, "wa_reaction")).toBe(0);
    expect(count(dir, "wa_vote")).toBe(0);
    expect(store.store(number, msg({ chat: community, id: "D" }), "live").outcome).toBe("discarded");
  });

  it("keeps the messages of a chat when a later group event says that it is still a group", () => {
    const { store } = open();
    store.store(number, msg({ chat: group, text: "needle" }), "live");
    expect(store.upsertGroup(number, { chat: group, kind: "group", title: "Team" })).toEqual({ droppedMedia: [] });
    expect(store.messages(number, group)).toHaveLength(1);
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

describe("storing a batch (AC-32)", () => {
  const sha = (n: number) => n.toString(16).padStart(64, "0");

  it("stores the messages in one transaction and counts the outcome", () => {
    const { store } = open();
    const batch = [msg({ id: "A" }), msg({ id: "B" }), msg({ id: "C" })];
    expect(store.storeMany(number, batch, "history").outcome).toBe("stored");
    expect(store.messages(number, person).map((m) => m.id).sort()).toEqual(["A", "B", "C"]);
    expect(store.messages(number, person).every((m) => m.source === "history")).toBe(true);
    expect(store.storeMany(number, batch, "history").outcome).toBe("duplicate");
    expect(store.storeMany(number, [], "history").outcome).toBe("discarded");
  });

  it("writes none of the batch when one message fails", () => {
    const { store, dir } = open();
    const bad = msg({ id: "BAD" });
    Object.defineProperty(bad, "text", {
      get() {
        throw new Error("fixture failure");
      },
    });
    expect(() => store.storeMany(number, [msg({ id: "A" }), bad], "history")).toThrow("fixture failure");
    expect(count(dir, "wa_message")).toBe(0);
  });

  it("refuses more messages than one batch holds", () => {
    const { store } = open();
    const many = Array.from({ length: HISTORY_BATCH_MESSAGES + 1 }, (_, i) => msg({ id: `M${i}` }));
    expect(() => store.storeMany(number, many, "history")).toThrow(RangeError);
  });

  it("applies the privacy rules to each message of a batch", () => {
    const { store } = open({ keepPrivate: (_n, chat) => chat === group });
    store.storeMany(number, [msg({ id: "A" }), msg({ id: "P", chat: group, text: "private words" })], "history");
    expect(store.messages(number, person)).toHaveLength(1);
    expect(store.search(number, "private")).toEqual([]);
  });

  it("does not drop a file that a later message of the batch uses again", () => {
    const { store } = open();
    const media = { mime: "image/jpeg", size: 3, sha256: sha(1), ref: "r1" };
    store.store(number, msg({ id: "A", kind: "image", media }), "live");
    const result = store.storeMany(number, [msg({ id: "A", change: "delete", text: undefined }), msg({ id: "B", kind: "image", media })], "history");
    expect(result.droppedMedia).toEqual([]);
  });
});

describe("a message that arrives past its time (AC-35)", () => {
  it("is not stored", () => {
    const { store, dir } = open({ now: () => 5_000 });
    expect(store.store(number, msg({ expires_at: 5_000 }), "history").outcome).toBe("discarded");
    expect(store.store(number, msg({ id: "M2", expires_at: 4_000 }), "live").outcome).toBe("discarded");
    expect(count(dir, "wa_message")).toBe(0);
  });
});

describe("the purge of expired messages (AC-35)", () => {
  const sha = (n: number) => n.toString(16).padStart(64, "0");

  it("removes the row, the search entry, the reactions and the votes, and lists unused media", () => {
    let time = 1_000;
    const { store, dir } = open({ now: () => time });
    const media = { mime: "image/jpeg", size: 3, sha256: sha(7), ref: "r7" };
    store.store(number, msg({ id: "M1", text: "needle gone", kind: "image", media, expires_at: 5_000 }), "live");
    store.store(number, msg({ id: "M2", text: "needle stays" }), "live");
    addReactionAndVote(store, person);
    time = 6_000;
    const purge = store.purgeExpired();
    expect(purge).toEqual({ removed: 1, droppedMedia: [sha(7)], more: false });
    expect(count(dir, "wa_message")).toBe(1);
    expect(count(dir, "wa_message_fts")).toBe(1);
    expect(count(dir, "wa_reaction")).toBe(0);
    expect(count(dir, "wa_vote")).toBe(0);
    expect(store.search(number, "needle").map((m) => m.id)).toEqual(["M2"]);
    expect(store.purgeExpired()).toEqual({ removed: 0, droppedMedia: [], more: false });
  });

  it("keeps a file that another message still uses", () => {
    let time = 1_000;
    const { store } = open({ now: () => time });
    const media = { mime: "image/jpeg", size: 3, sha256: sha(8), ref: "r8" };
    store.store(number, msg({ id: "M1", kind: "image", media, expires_at: 5_000 }), "live");
    store.store(number, msg({ id: "M2", kind: "image", media }), "live");
    time = 6_000;
    expect(store.purgeExpired().droppedMedia).toEqual([]);
  });

  it("works in limited steps and says when more is left", () => {
    let time = 1_000;
    const { store } = open({ now: () => time });
    for (let i = 0; i < 5; i++) store.store(number, msg({ id: `M${i}`, expires_at: 2_000 + i }), "live");
    time = 9_000;
    expect(store.purgeExpired(2)).toMatchObject({ removed: 2, more: true });
    expect(store.purgeExpired(2)).toMatchObject({ removed: 2, more: true });
    expect(store.purgeExpired(2)).toMatchObject({ removed: 1, more: false });
  });

  it("writes a log line with a count and no content", () => {
    let time = 1_000;
    const { store, dir } = open({ now: () => time });
    store.store(number, msg({ id: "M1", text: "needle", expires_at: 5_000 }), "live");
    time = 6_000;
    store.purgeExpired();
    const raw = new DatabaseSync(join(dir, "chats.db"), { readOnly: true });
    try {
      const rows = raw.prepare("SELECT event, detail FROM wa_log WHERE event = 'expired'").all();
      expect(rows).toEqual([{ event: "expired", detail: "1" }]);
    } finally {
      raw.close();
    }
  });
});

describe("reactions and poll votes", () => {
  const emojis = (dir: string) => rowsOf(dir, "wa_reaction").map((row) => row.emoji);
  const choices = (dir: string) => rowsOf(dir, "wa_vote").map((row) => JSON.parse(String(row.choice)));

  it("keeps the newest reaction of each person on each message", () => {
    const { store, dir } = open();
    store.store(number, msg({ chat: group }), "live");
    expect(store.storeReaction(number, react({ chat: group }))).toBe("stored");
    expect(store.storeReaction(number, react({ chat: group, emoji: "x", at: 3_000 }))).toBe("stored");
    expect(store.storeReaction(number, react({ chat: group, sender: "1555010002@s.whatsapp.net", emoji: "y" }))).toBe("stored");
    expect(rowsOf(dir, "wa_reaction")).toEqual([
      { number_id: number, chat_jid: group, message_id: "M1", sender: person, sender_alt: null, emoji: "x", at: 3_000 },
      { number_id: number, chat_jid: group, message_id: "M1", sender: "1555010002@s.whatsapp.net", sender_alt: null, emoji: "y", at: 2_000 },
    ]);
  });

  it.each([
    ["the new one names both", { sender: person }, { sender: annLid, sender_alt: person }],
    ["the old one names both", { sender: person, sender_alt: annLid }, { sender: annLid }],
  ])("keeps one of a person with two addresses when %s", (_case, first, second) => {
    const { store, dir } = open();
    const asVoter = ({ sender, sender_alt }: { sender: string; sender_alt?: string }) => ({ voter: sender, voter_alt: sender_alt });
    store.storeReaction(number, react({ chat: group, ...first }));
    store.storeVote(number, vote({ chat: group, ...asVoter(first) }));
    expect(store.storeReaction(number, react({ chat: group, ...second }))).toBe("duplicate");
    expect(store.storeVote(number, vote({ chat: group, ...asVoter(second) }))).toBe("duplicate");
    expect(store.storeReaction(number, react({ chat: group, ...second, emoji: "x", at: 3_000 }))).toBe("stored");
    expect(store.storeVote(number, vote({ chat: group, ...asVoter(second), options: [noodles], at: 3_000 }))).toBe("stored");
    // Both addresses are known now, so the first one alone still finds the newest one.
    expect(store.storeReaction(number, react({ chat: group, sender: person }))).toBe("discarded");
    expect(store.storeVote(number, vote({ chat: group, voter: person }))).toBe("discarded");
    expect(emojis(dir)).toEqual(["x"]);
    expect(choices(dir)).toEqual([[noodles]]);
  });

  it("changes nothing when the same one arrives again", () => {
    const { store, dir } = open();
    addReactionAndVote(store, person);
    expect(store.storeReaction(number, react())).toBe("duplicate");
    expect(store.storeVote(number, vote())).toBe("duplicate");
    expect(count(dir, "wa_reaction")).toBe(1);
    expect(count(dir, "wa_vote")).toBe(1);
  });

  it("takes the later one of two with the same time", () => {
    const { store, dir } = open();
    store.storeReaction(number, react());
    expect(store.storeReaction(number, react({ emoji: null }))).toBe("stored");
    expect(emojis(dir)).toEqual([""]);
  });

  it("does not let an older one replace a newer one", () => {
    const { store, dir } = open();
    store.storeReaction(number, react({ emoji: "new", at: 3_000 }));
    expect(store.storeReaction(number, react({ emoji: "old" }))).toBe("discarded");
    expect(emojis(dir)).toEqual(["new"]);
    store.storeVote(number, vote({ options: [noodles], at: 3_000 }));
    expect(store.storeVote(number, vote())).toBe("discarded");
    expect(choices(dir)).toEqual([[noodles]]);
  });

  it("does not bring back one that was taken back", () => {
    const { store, dir } = open();
    store.storeReaction(number, react({ emoji: null, at: 3_000 }));
    expect(store.storeReaction(number, react())).toBe("discarded");
    expect(emojis(dir)).toEqual([""]);
    store.storeVote(number, vote({ options: [], at: 3_000 }));
    expect(store.storeVote(number, vote())).toBe("discarded");
    expect(choices(dir)).toEqual([[]]);
  });

  it("treats the same options in another order as the same vote", () => {
    const { store } = open();
    store.storeVote(number, vote({ options: [rice, noodles] }));
    expect(store.storeVote(number, vote({ options: [noodles, rice] }))).toBe("duplicate");
  });

  it("keeps numbers, chats, messages and people apart", () => {
    const { store, dir } = open();
    const other = "1555010002@s.whatsapp.net";
    for (const [n, change] of [[number, {}], ["n2", {}], [number, { chat: group }]] as const) {
      expect(store.storeReaction(n, react(change))).toBe("stored");
      expect(store.storeVote(n, vote(change))).toBe("stored");
    }
    expect(store.storeReaction(number, react({ message: "M2" }))).toBe("stored");
    expect(store.storeReaction(number, react({ sender: other }))).toBe("stored");
    expect(store.storeVote(number, vote({ poll: "M2" }))).toBe("stored");
    expect(store.storeVote(number, vote({ voter: other }))).toBe("stored");
    expect(count(dir, "wa_reaction")).toBe(5);
    expect(count(dir, "wa_vote")).toBe(5);
  });

  it("keeps one that arrives before its message, and leaves the chat list alone", () => {
    const { store, dir } = open();
    addReactionAndVote(store, person);
    expect(store.chat(number, person)).toBeUndefined();
    expect(store.store(number, msg({ kind: "poll" }), "live").outcome).toBe("stored");
    expect(emojis(dir)).toEqual([thumb]);
    expect(choices(dir)).toEqual([[rice]]);
    store.storeReaction(number, react({ at: 9_000_000_000_000 }));
    expect(store.chat(number, person)?.lastAt).toBe(1_700_000_000_000);
  });

  it.each([
    ["with the message in the store", true],
    ["without the message in the store", false],
  ])("removes them with a message that is deleted for everyone, %s", (_name, arrived) => {
    const { store, dir } = open();
    if (arrived) store.store(number, msg(), "live");
    addReactionAndVote(store, person);
    store.storeReaction(number, react({ message: "M2" }));
    store.store(number, msg({ change: "delete", text: undefined }), "live");
    expect(rowsOf(dir, "wa_reaction").map((row) => row.message_id)).toEqual(["M2"]);
    expect(count(dir, "wa_vote")).toBe(0);
    expect(store.storeReaction(number, react({ at: 9_000 }))).toBe("discarded");
    expect(store.storeVote(number, vote({ at: 9_000 }))).toBe("discarded");
    expect(count(dir, "wa_reaction")).toBe(1);
  });

  it("stores none for a message that has expired", () => {
    let time = 1_000;
    const { store, dir } = open({ now: () => time });
    store.store(number, msg({ expires_at: 5_000 }), "live");
    time = 6_000;
    expect(store.storeReaction(number, react())).toBe("discarded");
    // This one came before its message, and the message came too late.
    store.storeReaction(number, react({ message: "M2" }));
    expect(store.store(number, msg({ id: "M2", expires_at: 5_000 }), "live").outcome).toBe("discarded");
    expect(count(dir, "wa_reaction")).toBe(0);
  });

  describe("when two people use the same message id", () => {
    const other = "1555010002@s.whatsapp.net";
    const live = msg({ chat: group });
    const expiring = msg({ chat: group, sender: other, expires_at: 5_000 });

    it("keeps them until the last of the messages is purged", () => {
      let time = 1_000;
      const { store, dir } = open({ now: () => time });
      store.store(number, { ...live, expires_at: 8_000 }, "live");
      store.store(number, expiring, "live");
      addReactionAndVote(store, group);
      time = 6_000;
      expect(store.purgeExpired().removed).toBe(1);
      expect(count(dir, "wa_reaction")).toBe(1);
      expect(count(dir, "wa_vote")).toBe(1);
      time = 9_000;
      expect(store.purgeExpired().removed).toBe(1);
      expect(count(dir, "wa_reaction")).toBe(0);
      expect(count(dir, "wa_vote")).toBe(0);
    });

    it("keeps them when the other message arrives already expired", () => {
      const { store, dir } = open({ now: () => 6_000 });
      store.store(number, live, "live");
      addReactionAndVote(store, group);
      expect(store.store(number, expiring, "live").outcome).toBe("discarded");
      expect(count(dir, "wa_reaction")).toBe(1);
      expect(count(dir, "wa_vote")).toBe(1);
    });

    it("stores a new one while one of the messages is still there", () => {
      let time = 1_000;
      const { store } = open({ now: () => time });
      store.store(number, live, "live");
      store.store(number, expiring, "live");
      time = 6_000;
      addReactionAndVote(store, group);
    });
  });

  it("writes nothing when a part of the work fails", () => {
    const { store, dir } = open();
    const raw = new DatabaseSync(join(dir, "chats.db"));
    raw.exec("CREATE TRIGGER fixture_failure BEFORE INSERT ON wa_log BEGIN SELECT RAISE(ABORT, 'fixture failure'); END");
    raw.close();
    expect(() => store.storeReaction(number, react())).toThrow("fixture failure");
    expect(() => store.storeVote(number, vote())).toThrow("fixture failure");
    expect(count(dir, "wa_reaction")).toBe(0);
    expect(count(dir, "wa_vote")).toBe(0);
  });

  it("stores none for a private chat, a community or a status update", () => {
    const { store, dir } = open({ keepPrivate: (_n, chat) => chat === person });
    store.upsertGroup(number, { chat: community, kind: "community" });
    for (const chat of [person, community, "status@broadcast"]) {
      expect(store.storeReaction(number, react({ chat }))).toBe("discarded");
      expect(store.storeVote(number, vote({ chat }))).toBe("discarded");
    }
    expect(count(dir, "wa_reaction")).toBe(0);
    expect(count(dir, "wa_vote")).toBe(0);
  });

  it("writes no person, chat, emoji or option to the log table", () => {
    const { store, dir } = open();
    addReactionAndVote(store, person);
    store.storeReaction(number, react({ at: 1 }));
    expect(rowsOf(dir, "wa_log").map((row) => [row.event, row.detail])).toEqual([
      ["stored", "reaction"],
      ["stored", "vote"],
      ["discarded", "older"],
    ]);
  });
});
