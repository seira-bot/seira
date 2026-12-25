import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { DOCUMENT_LIMITS, type DocumentAuthor } from "../../shared/document.ts";
import { openDocumentStore, type DocumentStore } from "./store.ts";

const BOT: DocumentAuthor = { kind: "bot", id: "mira" };
const ADA: DocumentAuthor = { kind: "person", id: "ada" };

let store: DocumentStore;
let id: string;
beforeEach(() => {
  store = openDocumentStore(":memory:");
  id = store.create({ threadId: "t1", title: "Plan", creator: ADA })!.id;
});
afterEach(() => store.close());

const seq = () => store.get(id)!.seq;
const texts = () => store.get(id)!.blocks.map((block) => `${block.id}:${block.text}`);
const insert = (text: string, after?: string | null) => ({ op: "insert", block: { type: "paragraph", text }, ...(after !== undefined ? { after } : {}) });
const set = (block: string, text: string) => ({ op: "update", id: block, set: { text } });
function write(author: DocumentAuthor, ops: unknown[], title?: string): string {
  const outcome = store.write(id, { author, base: seq(), ops, ...(title !== undefined ? { title } : {}) });
  if (!outcome.ok) throw new Error(JSON.stringify(outcome));
  return outcome.writeId ?? "";
}
const seed = (...list: string[]) => void write(ADA, list.map((text) => insert(text)));

describe("taking back a bot's write", () => {
  it("removes what it added, brings back what it changed and deleted at the old place and id, and undoes a move", () => {
    seed("a", "b", "c", "d", "e");
    const before = texts();
    const writeId = write(BOT, [insert("new", "b1"), set("b2", "B"), { op: "delete", id: "b3" }, { op: "delete", id: "b4" }, { op: "move", id: "b5", after: null }]);
    expect(texts()).toEqual(["b5:e", "b1:a", "b6:new", "b2:B"]);
    expect(store.undo(writeId, ADA)).toMatchObject({ ok: true, restored: 5, skipped: 0, changed: true, state: { seq: 3, blockCount: 5 } });
    expect(texts()).toEqual(before);
    const blocks = store.get(id)!.blocks;
    expect(blocks[0]).toMatchObject({ seq: 1, by: ADA });
    for (const block of blocks.slice(1)) expect(block).toMatchObject({ seq: 3, by: ADA });
  });

  it("puts a deleted block beside its nearest neighbour that is still there", () => {
    seed("a", "b", "c", "d");
    const writeId = write(BOT, [{ op: "delete", id: "b3" }]);
    write(ADA, [{ op: "delete", id: "b2" }, insert("x", "b1")]);
    store.undo(writeId, ADA);
    expect(texts()).toEqual(["b1:a", "b3:c", "b5:x", "b4:d"]);
    const first = write(BOT, [{ op: "delete", id: "b1" }]);
    store.undo(first, ADA);
    expect(texts()[0]).toBe("b1:a");
  });

  it("skips what someone changed or deleted since, and never writes over it", () => {
    seed("a", "b", "c", "d");
    const writeId = write(BOT, [set("b1", "A"), set("b2", "B"), { op: "move", id: "b3", after: null }, insert("n"), insert("m")]);
    write(ADA, [set("b1", "mine"), { op: "delete", id: "b2" }, set("b3", "moved, mine"), set("b5", "kept")]);
    expect(store.undo(writeId, ADA)).toMatchObject({ ok: true, restored: 1, skipped: 4 });
    expect(texts()).toEqual(["b3:moved, mine", "b1:mine", "b4:d", "b5:kept"]);
  });

  it("takes a title back unless someone renamed the document since", () => {
    const first = write(BOT, [insert("a")], "Bot's plan");
    expect(store.undo(first, ADA)).toMatchObject({ restored: 2, skipped: 0, state: { title: "Plan" } });
    expect(store.write(id, { author: BOT, base: 1, ops: [], title: "Again" })).toMatchObject({ ok: false, refused: [{ code: "document_changed" }] });
    const second = write(BOT, [insert("b")], "Bot's plan");
    write(ADA, [], "Mine");
    expect(store.undo(second, ADA)).toMatchObject({ restored: 1, skipped: 1, state: { title: "Mine" } });
  });

  it("refuses a bot's later write to a restored block when its seq is from before the undo", () => {
    seed("a", "b");
    const writeId = write(BOT, [set("b1", "A"), { op: "delete", id: "b2" }]);
    store.undo(writeId, ADA);
    for (const block of ["b1", "b2"]) {
      expect(store.write(id, { author: BOT, base: 2, ops: [set(block, "again")] })).toMatchObject({ ok: false, refused: [{ id: block, code: "document_changed" }] });
    }
    expect(store.write(id, { author: BOT, base: 3, ops: [set("b1", "again")] }).ok).toBe(true);
    expect(store.write(id, { author: BOT, base: 2, ops: [insert("more")] })).toMatchObject({ ok: true, seen: 2 });
  });

  it("takes several writes to one block back one by one, newest first", () => {
    seed("a", "b");
    const first = write(BOT, [set("b1", "A"), insert("new")], "One");
    const second = write(BOT, [set("b1", "AA"), set("b3", "newer")], "Two");
    const third = write(BOT, [set("b1", "AAA"), { op: "delete", id: "b3" }]);
    expect(store.undo(third, ADA)).toMatchObject({ restored: 2, skipped: 0 });
    expect(store.undo(second, ADA)).toMatchObject({ restored: 3, skipped: 0, state: { title: "One" } });
    const fourth = write(BOT, [set("b1", "again")]);
    expect(store.undo(fourth, ADA)).toMatchObject({ restored: 1, skipped: 0 });
    expect(store.undo(first, ADA)).toMatchObject({ restored: 3, skipped: 0, state: { title: "Plan" } });
    expect(texts()).toEqual(["b1:a", "b2:b"]);
  });

  it("still skips a block that someone changed between two undos", () => {
    seed("a");
    const first = write(BOT, [set("b1", "A")]);
    const second = write(BOT, [set("b1", "AA")]);
    store.undo(second, ADA);
    write(ADA, [set("b1", "mine")]);
    expect(store.undo(first, ADA)).toMatchObject({ restored: 0, skipped: 1 });
    expect(texts()).toEqual(["b1:mine"]);
  });

  it("works once, keeps no undo of a person's write, and does not know an id it never gave", () => {
    seed("a");
    const writeId = write(BOT, [set("b1", "A")]);
    expect(store.undo(writeId, ADA).ok).toBe(true);
    expect(store.undo(writeId, ADA)).toEqual({ ok: false, code: "already_undone" });
    expect(write(ADA, [insert("mine")])).toBe("");
    expect(store.undo("dw_none", ADA)).toEqual({ ok: false, code: "document_not_found" });
    expect(store.writtenDocument("dw_none")).toBeNull();
  });

  it("keeps as many changes as fit the byte limit, the newest ones", () => {
    const text = (char: string) => char.repeat(DOCUMENT_LIMITS.text);
    write(ADA, Array.from({ length: 45 }, () => insert(text("a"))));
    const ids = Array.from({ length: 12 }, (_, round) => write(BOT, Array.from({ length: 45 }, (_block, index) => set(`b${(index + 1).toString(36)}`, text(String.fromCharCode(98 + round))))));
    const kept = ids.map((id) => store.writtenDocument(id) !== null);
    expect(kept).toEqual(ids.map((_, index) => index >= 4));
    expect(store.undo(ids.at(-1)!, ADA)).toMatchObject({ ok: true, restored: 45, skipped: 0 });
  });

  it("leaves out a deleted block that no longer fits, but never loses a moved one", () => {
    const all = Array.from({ length: DOCUMENT_LIMITS.blocks }, (_, index) => insert(String(index)));
    write(ADA, all);
    const writeId = write(BOT, [{ op: "delete", id: "b1" }, { op: "move", id: "b2" }]);
    write(ADA, [insert("last")]);
    expect(store.undo(writeId, ADA)).toMatchObject({ restored: 1, skipped: 1, state: { blockCount: DOCUMENT_LIMITS.blocks } });
    expect(texts()[0]).toBe("b2:1");
  });

  it("changes nothing when the old text would make the document too large, and can be tried again", () => {
    const big = "x".repeat(DOCUMENT_LIMITS.text);
    write(ADA, Array.from({ length: 45 }, () => insert(big)));
    const writeId = write(BOT, Array.from({ length: 10 }, (_, index) => ({ op: "delete", id: `b${index + 1}` })));
    write(ADA, Array.from({ length: 10 }, () => insert(big)));
    const at = seq();
    expect(store.undo(writeId, ADA)).toEqual({ ok: false, code: "document_too_big" });
    expect(seq()).toBe(at);
    write(ADA, Array.from({ length: 10 }, (_, index) => ({ op: "delete", id: `b${(index + 46).toString(36)}` })));
    expect(store.undo(writeId, ADA)).toMatchObject({ ok: true, restored: 10 });
  });
});

describe("a run of bot writes", () => {
  it("goes back in one undo, to the state before the first one", () => {
    seed("a", "b");
    const before = texts();
    const run = write(BOT, [set("b1", "A1"), insert("n")], "One");
    for (const later of [write(BOT, [set("b1", "A2"), set("b3", "n2"), { op: "delete", id: "b2" }], "Two"), write(BOT, [{ op: "delete", id: "b3" }])]) {
      expect(store.joinRun(later, run)).toBe(true);
    }
    expect(store.undo(run, ADA)).toMatchObject({ ok: true, restored: 3, skipped: 0, state: { seq: 5, title: "Plan" } });
    expect(texts()).toEqual(before);
  });

  it("stops at a person's edit made between two of its writes", () => {
    seed("a", "b");
    const run = write(BOT, [set("b1", "bot"), set("b2", "B")]);
    write(ADA, [set("b1", "Ada")]);
    store.joinRun(write(BOT, [set("b1", "bot again")]), run);
    expect(store.undo(run, ADA)).toMatchObject({ restored: 2, skipped: 0 });
    expect(texts()).toEqual(["b1:Ada", "b2:b"]);
  });

  it("takes no write after its undo, and none of another document", () => {
    const run = write(BOT, [insert("a")]);
    const other = store.create({ threadId: "t1", title: "Other", creator: BOT })!;
    const elsewhere = store.write(other.id, { author: BOT, base: 0, ops: [insert("x")] });
    expect(elsewhere.ok && store.joinRun(elsewhere.writeId!, run)).toBe(false);
    store.undo(run, ADA);
    const next = write(BOT, [insert("b")]);
    expect(store.joinRun(next, run)).toBe(false);
    expect(store.undo(next, ADA)).toMatchObject({ ok: true, restored: 1 });
  });
});

describe("the kept writes in the file", () => {
  let dir: string;
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "document-undo-")); });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));
  const raw = <T>(run: (db: DatabaseSync) => T): T => {
    const db = new DatabaseSync(join(dir, "documents.db"));
    try { return run(db); } finally { db.close(); }
  };
  const keptFor = () => raw((db) => db.prepare("SELECT document_id AS id FROM document_writes ORDER BY seq").all().map((row) => row.id));

  it("start in a file that was made before them, and survive a restart", () => {
    let disk = openDocumentStore(dir);
    const doc = disk.create({ threadId: "t1", title: "Old", creator: ADA })!;
    disk.write(doc.id, { author: ADA, base: 0, ops: [insert("a")] });
    disk.close();
    raw((db) => db.exec("DROP TABLE document_writes"));
    disk = openDocumentStore(dir);
    const wrote = disk.write(doc.id, { author: BOT, base: 1, ops: [set("b1", "A")] });
    disk.close();
    disk = openDocumentStore(dir);
    expect(wrote.ok && disk.undo(wrote.writeId!, ADA)).toMatchObject({ ok: true, restored: 1, state: { blocks: [{ id: "b1", text: "a" }] } });
    disk.close();
  });

  it("and the pictures of a document that an older version deleted go when the file opens", () => {
    let disk = openDocumentStore(dir);
    const picture = (attachment: string) => ({ op: "insert", block: { type: "image", attachment } });
    const [gone, stays] = ["t1", "t2"].map((threadId) => disk.create({ threadId, title: "", creator: BOT })!.id);
    disk.write(gone!, { author: BOT, base: 0, pictureOk: () => true, ops: [picture("own.png"), picture("both.png")] });
    disk.write(stays!, { author: BOT, base: 0, pictureOk: () => true, ops: [picture("both.png")] });
    disk.close();
    raw((db) => db.prepare("DELETE FROM documents WHERE id = ?").run(gone!));
    disk = openDocumentStore(dir);
    expect(disk.pictures()).toEqual(["both.png"]);
    expect(disk.pendingReleases()).toEqual(["own.png"]);
    expect(disk.threadsUsingPicture("own.png")).toEqual([]);
    expect(disk.threadsUsingPicture("both.png")).toEqual(["t2"]);
    disk.close();
    expect(keptFor()).toEqual([stays]);
  });

  it("go with their document and with its conversation, and no others go", () => {
    const disk = openDocumentStore(dir);
    const [one, two, three] = ["t1", "t1", "t2"].map((threadId) => {
      const doc = disk.create({ threadId, title: "", creator: BOT })!;
      disk.write(doc.id, { author: BOT, base: 0, ops: [insert("a")] });
      return doc.id;
    });
    expect(keptFor()).toHaveLength(3);
    disk.remove(one!);
    expect(keptFor().sort()).toEqual([two, three].sort());
    disk.dropThread("t1");
    expect(keptFor()).toEqual([three]);
    disk.close();
  });

  it("go when the store opens and an older version of the app deleted their document", () => {
    let disk = openDocumentStore(dir);
    const [gone, stays] = ["t1", "t1"].map((threadId) => {
      const doc = disk.create({ threadId, title: "", creator: BOT })!;
      disk.write(doc.id, { author: BOT, base: 0, ops: [insert("a")] });
      return doc.id;
    });
    disk.close();
    raw((db) => db.prepare("DELETE FROM documents WHERE id = ?").run(gone!));
    disk = openDocumentStore(dir);
    expect(keptFor()).toEqual([stays]);
    disk.close();
  });

  it("are forgotten when the document has changed too often since, a run as a whole", () => {
    const disk = openDocumentStore(dir);
    const doc = disk.create({ threadId: "t1", title: "", creator: BOT })!;
    const bot = () => { const wrote = disk.write(doc.id, { author: BOT, base: disk.get(doc.id)!.seq, ops: [insert("a")] }); return wrote.ok ? wrote.writeId! : ""; };
    const lone = bot(), run = bot();
    raw((db) => db.prepare("UPDATE documents SET seq = ?").run(DOCUMENT_LIMITS.keptChanges));
    disk.joinRun(bot(), run);
    bot();
    expect(disk.writtenDocument(lone)).toBeNull();
    expect(disk.undo(run, ADA)).toMatchObject({ ok: true, restored: 2 });
    disk.close();
  });
});
