import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import type { DocumentAuthor, DocumentBlock } from "../../shared/document.ts";
import { createWorkspaceBackupSnapshot, stagedWorkspaceData, stageWorkspaceBackup } from "../workspace-backup.ts";
import { openDocumentStore, type DocumentStore } from "./store.ts";

const BOT: DocumentAuthor = { kind: "bot", id: "mira" };
const ADA: DocumentAuthor = { kind: "person", id: "ada" };
const GUEST: DocumentAuthor = { kind: "guest", id: "g1" };
const PASSWORD = "correct horse battery staple";

const folders: string[] = [];
const folder = () => { const path = mkdtempSync(join(tmpdir(), "document-guest-")); folders.push(path); return path; };
let dir: string;
let store: DocumentStore;
let id: string;
const reopen = (path = dir) => { store.close(); store = openDocumentStore(path); };
beforeEach(() => {
  dir = folder();
  store = openDocumentStore(dir);
  id = store.create({ threadId: "t1", title: "Plan", creator: ADA })!.id;
  store.write(id, { author: ADA, base: 0, ops: ["a", "b", "c"].map((text) => ({ op: "insert", block: { type: "paragraph", text } })) });
});
afterEach(() => {
  store.close();
  for (const path of folders.splice(0)) rmSync(path, { recursive: true, force: true });
});
const raw = <T>(run: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(join(dir, "documents.db"));
  try { return run(db); } finally { db.close(); }
};

/** Data format 3, as a later version of the app leaves it: the guest changed block b2. */
function guestWrites(): void {
  store.close();
  raw((db) => {
    const row = db.prepare("SELECT blocks, writers, seq FROM documents WHERE id = ?").get(id) as { blocks: string; writers: string; seq: number };
    const seq = row.seq + 1;
    const blocks = (JSON.parse(row.blocks) as DocumentBlock[]).map((block) => (block.id === "b2" ? { ...block, text: "guest's", seq, by: GUEST } : block));
    db.prepare("UPDATE documents SET blocks = ?, writers = ?, seq = ?, guest_wrote = 1 WHERE id = ?").run(JSON.stringify(blocks), JSON.stringify([...JSON.parse(row.writers), [seq, "guest", "g1"]]), seq, id);
  });
  store = openDocumentStore(dir);
}
const marks = () => [store.get(id)!.guestWrote, store.summary(id)!.guestWrote, store.list("t1")[0]!.guestWrote, store.recent(5)[0]!.guestWrote];
const MARKED = [true, true, true, true];
const block = (name: string) => store.get(id)!.blocks.find((one) => one.id === name)!;
const write = (author: DocumentAuthor, ops: unknown[], base = store.get(id)!.seq) => store.write(id, { author, base, ops });

describe("a document that a guest wrote in", () => {
  it("is marked in every read, names the guest at their block, and any other document has no mark", () => {
    expect(marks()).toEqual([undefined, undefined, undefined, undefined]);
    expect(store.get(id)).not.toHaveProperty("guestWrote");
    guestWrites();
    expect(marks()).toEqual(MARKED);
    expect(block("b2")).toMatchObject({ text: "guest's", by: GUEST });
    const other = store.create({ threadId: "t1", title: "Other", creator: BOT })!;
    expect(store.get(other.id)).not.toHaveProperty("guestWrote");
  });

  it("counts the guest as someone else for a bot and a person", () => {
    guestWrites();
    for (const author of [BOT, ADA, { kind: "person", id: "g1" } as const]) expect(write(author, [{ op: "delete", id: "b2" }], 1)).toMatchObject({ ok: false, refused: [{ id: "b2", code: "document_changed" }] });
    expect(write(ADA, [{ op: "update", id: "b1", set: { text: "a2" } }], 1)).toMatchObject({ ok: true, seen: 1 });
  });

  it("keeps its mark through an edit, a move, an undo and a rename, also when no block names the guest any more", () => {
    guestWrites();
    const bot = write(BOT, [{ op: "update", id: "b2", set: { text: "bot's" } }, { op: "move", id: "b3", after: null }]);
    expect([bot.ok, marks()]).toEqual([true, MARKED]);
    if (!bot.ok) return;
    expect(store.undo(bot.writeId!, ADA)).toMatchObject({ ok: true, restored: 2, state: { guestWrote: true } });
    expect(block("b2")).toMatchObject({ text: "guest's", by: ADA });
    expect(write(ADA, [{ op: "move", id: "b2", after: "b3" }, { op: "delete", id: "b1" }])).toMatchObject({ ok: true, state: { guestWrote: true } });
    expect(store.write(id, { author: ADA, base: store.get(id)!.seq, ops: [], title: "New" })).toMatchObject({ ok: true, state: { title: "New", guestWrote: true } });
    write(ADA, store.get(id)!.blocks.map((one) => ({ op: "delete", id: one.id })));
    expect(JSON.stringify(store.get(id))).not.toContain('"guest"');
    reopen();
    expect(marks()).toEqual(MARKED);
  });

  it("keeps its blocks and its mark through a backup and a restore", async () => {
    guestWrites();
    writeFileSync(join(dir, "bots.json"), "[]");
    writeFileSync(join(dir, "config.json"), "{}");
    const made = await createWorkspaceBackupSnapshot(dir, { password: PASSWORD, appVersion: "test" });
    const destination = folder();
    const staged = await stageWorkspaceBackup(destination, made.path, { password: PASSWORD, currentAppVersion: "test" });
    reopen(stagedWorkspaceData(destination, staged.id).data);
    expect(marks()).toEqual(MARKED);
    expect(block("b2")).toMatchObject({ text: "guest's", by: GUEST });
  }, 60_000);

  it("reads a file from before the mark, and one an older version wrote in after it", () => {
    store.close();
    raw((db) => db.exec("ALTER TABLE documents DROP COLUMN guest_wrote"));
    store = openDocumentStore(dir);
    expect(marks()).toEqual([undefined, undefined, undefined, undefined]);
    guestWrites();
    store.close();
    raw((db) => db.prepare("UPDATE documents SET title = ?, seq = seq + 1 WHERE id = ?").run("Older", id));
    store = openDocumentStore(dir);
    expect([store.get(id)!.title, ...marks()]).toEqual(["Older", ...MARKED]);
  });
});

describe("a guest as the writer", () => {
  it("is refused by the store in this version, and nothing changes", () => {
    guestWrites();
    const bot = write(BOT, [{ op: "update", id: "b1", set: { text: "bot's" } }]);
    const now = store.get(id);
    const refused = "A guest cannot write in documents yet.";
    expect(() => write(GUEST, [{ op: "delete", id: "b1" }])).toThrow(refused);
    expect(() => store.undo(bot.ok ? bot.writeId! : "", GUEST)).toThrow(refused);
    expect(() => store.create({ threadId: "t2", title: "", creator: GUEST })).toThrow(refused);
    expect(() => store.createWith({ threadId: "t2", title: "", creator: GUEST, blocks: [] })).toThrow(refused);
    expect([store.get(id), store.list("t2")]).toEqual([now, []]);
  });
});
