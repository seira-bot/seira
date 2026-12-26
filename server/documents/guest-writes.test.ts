import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { DOCUMENT_LIMITS as L, type DocumentAuthor } from "../../shared/document.ts";
import { createGuestWrites } from "./guest-writes.ts";
import { openDocumentStore, type DocumentGuestWrite, type DocumentStore, type DocumentWrite } from "./store.ts";

const ADA: DocumentAuthor = { kind: "person", id: "ada" };
const BOT: DocumentAuthor = { kind: "bot", id: "mira" };

let dir: string;
let store: DocumentStore;
let id: string;
let count = 0;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "document-guests-"));
  store = openDocumentStore(dir, { guestsWrite: true, now: () => 1_000 });
  id = store.create({ threadId: "t1", title: "Plan", creator: ADA })!.id;
  write(ADA, [insert("a"), insert("b"), insert("c")]);
});
afterEach(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });

const raw = <T>(run: (db: DatabaseSync) => T): T => {
  const db = new DatabaseSync(join(dir, "documents.db"));
  try { return run(db); } finally { db.close(); }
};
const rows = (table: string) => raw((db) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n);
const seq = () => store.get(id)!.seq;
const texts = () => store.get(id)!.blocks.map((block) => `${block.id}:${block.text}`);
const insert = (text: string) => ({ op: "insert", block: { type: "paragraph", text } });
const set = (block: string, text: string) => ({ op: "update", id: block, set: { text } });
const key = (page = "page-of-some-guest") => `${page}_${++count}`;
const write = (author: DocumentAuthor, ops: unknown[], more: { key?: string; base?: number } = {}) => store.write(id, { author, base: seq(), ops, ...more });
const guest = (ops: unknown, more: { guest?: string; key?: string; base?: number } = {}) => store.guestWrite(id, { guest: "g1", key: key(), base: seq(), ops, ...more });
/** A bot can change the document only while guests can't. */
const writeAsBot = (ops: unknown[]) => {
  store.stopGuests(id);
  const outcome = write(BOT, ops);
  if (store.versionBeforeGuests(id)) store.resumeGuests(id);
  return outcome;
};
const code = (outcome: DocumentGuestWrite | DocumentWrite) => (outcome.ok ? "ok" : outcome.code === "refused" ? outcome.refused[0]!.code : outcome.code);
/** As if the guests' undo list held this much more than it does. */
const fill = (bytes: number) => raw((db) => db.prepare("UPDATE document_guest_writes SET bytes = bytes + ? WHERE document_id = ? AND seq = (SELECT MIN(seq) FROM document_guest_writes)").run(bytes, id));

describe("the version from before guests", () => {
  it("is the document as editing started, whatever anyone writes after, and guests can't write without it", () => {
    expect([store.versionBeforeGuests(id), code(guest([set("b1", "g")]))]).toEqual([null, "guest_closed"]);
    const before = store.get(id)!;
    expect(store.startGuests(id)).toBe(true);
    expect(code(guest([set("b1", "g")]))).toBe("ok");
    write(ADA, [{ op: "delete", id: "b2" }]);
    expect(store.versionBeforeGuests(id)).toEqual({ seq: before.seq, title: "Plan", blocks: before.blocks, createdAt: 1_000 });
    store.startGuests(id);
    expect(store.versionBeforeGuests(id)!.blocks.map((block) => block.text)).toEqual(["g", "c"]);
    expect([store.startGuests("doc_0000000000000000"), code(store.guestWrite("doc_0000000000000000", { guest: "g1", key: key(), base: 0, ops: [] }))]).toEqual([false, "document_not_found"]);
  });

  it("keeps its pictures while the document takes new ones", () => {
    store.write(id, { author: ADA, base: seq(), pictureOk: () => true, ops: [{ op: "insert", block: { type: "image", attachment: "old.png" } }] });
    store.startGuests(id);
    write(ADA, [{ op: "delete", id: "b4" }]);
    for (let i = 0; i < L.pictureFiles + 5; i += 1) store.addPicture(id, `new${i}.png`);
    expect([store.hasPicture("t1", "old.png"), store.hasPicture("t1", "new0.png")]).toEqual([true, false]);
  });

  it("goes with the document, and so does the guests' undo list, also when an older version of the app deleted it", () => {
    const open = () => { store.startGuests(id); guest([insert("g")]); expect([rows("document_versions"), rows("document_guest_writes")]).toEqual([1, 1]); };
    open();
    store.remove(id);
    expect([rows("document_versions"), rows("document_guest_writes")]).toEqual([0, 0]);
    id = store.create({ threadId: "t1", title: "", creator: ADA })!.id;
    open();
    raw((db) => db.exec("DELETE FROM documents"));
    store.close();
    store = openDocumentStore(dir);
    expect([rows("document_versions"), rows("document_guest_writes")]).toEqual([0, 0]);
  });
});

describe("taking back what guests wrote", () => {
  beforeEach(() => void store.startGuests(id));

  it("brings back what they changed and deleted, keeps the mark, and leaves later changes of others", () => {
    guest([set("b1", "g"), { op: "delete", id: "b2" }, insert("new")]);
    guest([set("b3", "h"), { op: "move", id: "b3", after: null }], { guest: "g2" });
    write(ADA, [set("b4", "mine")]);
    expect(store.undoGuests(id, ADA)).toMatchObject({ ok: true, restored: 3, skipped: 1, changed: true, state: { guestWrote: true } });
    expect(texts()).toEqual(["b1:a", "b2:b", "b3:c", "b4:mine"]);
    expect(JSON.stringify(store.get(id)!.blocks)).not.toContain('"guest"');
    store.close();
    store = openDocumentStore(dir);
    expect([store.get(id)!.guestWrote, store.summary(id)!.guestWrote]).toEqual([true, true]);
    expect(store.undoGuests(id, ADA)).toMatchObject({ ok: true, restored: 0, changed: false });
  });

  it("can take back one guest and later the other", () => {
    guest([set("b1", "one")]);
    guest([set("b1", "two"), set("b2", "two")], { guest: "g2" });
    expect(store.undoGuests(id, ADA, "g2")).toMatchObject({ restored: 2 });
    expect(texts()).toEqual(["b1:one", "b2:b", "b3:c"]);
    expect(store.undoGuests(id, ADA, "g1")).toMatchObject({ restored: 1 });
    expect(texts()).toEqual(["b1:a", "b2:b", "b3:c"]);
  });

  it("finds its work again after a bot that wrote over it was undone, and the other way round", () => {
    guest([set("b1", "guest's")]);
    const bot = writeAsBot([set("b1", "bot's")]);
    store.undo(bot.ok ? bot.writeId! : "", ADA);
    expect(texts()[0]).toBe("b1:guest's");
    expect(store.undoGuests(id, ADA)).toMatchObject({ restored: 1 });
    const first = writeAsBot([set("b2", "bot's")]);
    guest([set("b2", "guest's")]);
    store.undoGuests(id, ADA);
    expect(texts()).toEqual(["b1:a", "b2:bot's", "b3:c"]);
    expect(store.undo(first.ok ? first.writeId! : "", ADA)).toMatchObject({ restored: 1 });
    expect(texts()).toEqual(["b1:a", "b2:b", "b3:c"]);
  });

  it("takes back in a second go what lay under a change that was undone since", () => {
    guest([set("b1", "one"), insert("new")]);
    guest([set("b1", "two"), { op: "delete", id: "b4" }], { guest: "g2" });
    expect(store.undoGuests(id, ADA, "g1")).toMatchObject({ restored: 0, skipped: 2, changed: false });
    expect(store.undoGuests(id, ADA, "g2")).toMatchObject({ restored: 2 });
    expect(texts()).toEqual(["b1:one", "b2:b", "b3:c", "b4:new"]);
    expect(store.undoGuests(id, ADA)).toMatchObject({ restored: 2, skipped: 0 });
    expect(texts()).toEqual(["b1:a", "b2:b", "b3:c"]);
    guest([set("b2", "guest's")]);
    const bot = writeAsBot([{ op: "delete", id: "b2" }]);
    expect(store.undoGuests(id, ADA)).toMatchObject({ skipped: 1 });
    store.undo(bot.ok ? bot.writeId! : "", ADA);
    expect(texts()[1]).toBe("b2:guest's");
    store.undoGuests(id, ADA);
    expect([texts(), rows("document_guest_writes")]).toEqual([["b1:a", "b2:b", "b3:c"], 0]);
  });

  it("does not bring back a block that a person deleted after the guest's deletion was undone", () => {
    guest([{ op: "delete", id: "b2" }, set("b1", "g")]);
    write(ADA, [set("b1", "mine")]);
    store.undoGuests(id, ADA);
    write(ADA, [{ op: "delete", id: "b2" }]);
    store.undoGuests(id, ADA);
    expect(texts()).toEqual(["b1:mine", "b3:c"]);
  });

  it("ends with the text from before guests, in whatever order they are undone", () => {
    let state = 7;
    const pick = (n: number) => { state = (state * 48_271) % 2_147_483_647; return state % n; };
    for (let round = 0; round < 150; round += 1) {
      const words = () => store.get(id)!.blocks.map((block) => block.text).sort();
      const before = words();
      for (let i = 0; i < 6; i += 1) {
        const ids = store.get(id)!.blocks.map((block) => block.id), some = ids[pick(ids.length)]!;
        const ops = [[insert(`n${i}`)], [set(some, `s${i}`)], ids.length > 1 ? [{ op: "delete", id: some }] : [insert("x")], [{ op: "move", id: some, after: null }]][pick(4)]!;
        expect(code(guest(ops, { guest: `g${pick(3)}` }))).toBe("ok");
      }
      for (const who of ["g0", "g1", "g2"]) store.undoGuests(id, ADA, who);
      for (let left = 3; left > 0; left -= 1) store.undoGuests(id, ADA);
      expect([round, words()]).toEqual([round, before]);
    }
  });

  it("changes nothing when a step of it fails, and neither does a write", () => {
    guest([set("b1", "g")]);
    const now = store.get(id), fails = (when: string) => raw((db) => db.exec(`CREATE TRIGGER broken ${when} BEGIN SELECT RAISE(ABORT, 'broken'); END`));
    fails("BEFORE UPDATE ON documents");
    expect(() => store.undoGuests(id, ADA)).toThrow("broken");
    raw((db) => db.exec("DROP TRIGGER broken"));
    fails("BEFORE INSERT ON document_guest_writes");
    expect(() => guest([set("b2", "g")])).toThrow("broken");
    raw((db) => db.exec("DROP TRIGGER broken"));
    expect([store.get(id), rows("document_guest_writes")]).toEqual([now, 1]);
    expect(store.undoGuests(id, ADA)).toMatchObject({ restored: 1 });
  });

  it("is for people and bots, and does nothing to a missing document", () => {
    guest([set("b1", "g")]);
    expect(() => store.undoGuests(id, { kind: "guest", id: "g1" })).toThrow();
    expect(texts()[0]).toBe("b1:g");
    expect(store.undoGuests("doc_0000000000000000", ADA)).toMatchObject({ ok: false, code: "document_not_found" });
  });
});

describe("the guests' undo list", () => {
  beforeEach(() => void store.startGuests(id));

  it.each([["its size", () => fill(L.guestKeptBytes)], ["its count", () => raw((db) => db.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT INTO document_guest_writes (document_id, seq, guest, bytes, kept) SELECT ?, -i, 'g2', 1, '{\"seq\":-1,\"blocks\":[],\"order\":[],\"title\":null}' FROM n").run(L.guestKeptWrites - 1, id))]] as const)(
    "stops guests when it is full by %s, and only guests, until the person has looked", (_, full) => {
      guest([set("b1", "g")]);
      const looked = seq();
      full();
      const now = store.get(id);
      expect([code(guest([insert("more")])), code(guest([insert("more")], { guest: "g3" }))]).toEqual(["guest_undo_full", "guest_undo_full"]);
      expect(store.get(id)).toEqual(now);
      expect([code(write(ADA, [insert("mine")])), code(writeAsBot([insert("bot's")]))]).toEqual(["ok", "ok"]);
      store.sawGuests(id, -L.guestKeptWrites);
      expect(code(guest([insert("more")]))).toBe("guest_undo_full");
      store.sawGuests(id, looked);
      expect(code(guest([insert("more")]))).toBe("ok");
    });

  it("counts the write that comes in", () => {
    guest([set("b1", "g")]);
    fill(L.guestKeptBytes - 2_000);
    write(ADA, [insert("x".repeat(3_000))]);
    expect([code(guest([{ op: "delete", id: "b4" }], { guest: "g2" })), code(guest([set("b2", "g")], { guest: "g2" }))]).toEqual(["guest_undo_full", "ok"]);
  });

  it.each([["size", (one: string) => raw((db) => db.prepare("UPDATE document_guest_writes SET bytes = ? WHERE guest = ?").run(L.guestKeptBytes / 2, one))], ["count", (one: string) => raw((db) => db.prepare("WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?) INSERT INTO document_guest_writes (document_id, seq, guest, bytes, kept) SELECT ?, -i - 5000 * unicode(substr(?, 2)), ?, 1, '{}' FROM n").run(L.guestKeptWrites / 2 - 1, id, one, one))]] as const)(
    "gives one guest half of its %s, so that one alone does not stop the others", (_, half) => {
      guest([set("b1", "g")]);
      half("g1");
      expect([code(guest([insert("more")])), code(guest([insert("more")], { guest: "g2" }))]).toEqual(["guest_undo_full", "ok"]);
      half("g2");
      expect(code(guest([insert("more")], { guest: "g3" }))).toBe("guest_undo_full");
    });

  it("drops what the person has looked at, also under a newer write that was skipped, and nothing newer", () => {
    guest([insert("old")]);
    guest([set("b1", "skipped")], { guest: "g2" });
    write(ADA, [set("b1", "mine")]);
    store.undoGuests(id, ADA, "g2");
    store.sawGuests(id, seq());
    raw((db) => db.prepare("UPDATE document_guest_writes SET bytes = ? WHERE guest = 'g2'").run(L.guestKeptBytes - 5_000));
    raw((db) => db.prepare("UPDATE document_guest_writes SET bytes = 5000 WHERE guest = 'g1'").run());
    guest([insert("new")], { guest: "g3" });
    expect(raw((db) => db.prepare("SELECT guest FROM document_guest_writes ORDER BY seq").all().map((row) => row.guest))).toEqual(["g2", "g3"]);
    expect(store.undoGuests(id, ADA)).toMatchObject({ restored: 1 });
    expect(texts()).toEqual(["b1:mine", "b2:b", "b3:c", "b4:old"]);
  });

  it("keeps a deleted block that finds no room, for when there is some", () => {
    guest([{ op: "delete", id: "b2" }]);
    const room = () => L.blocks - store.get(id)!.blocks.length;
    while (room() > 0) write(ADA, Array.from({ length: Math.min(room(), L.opsPerWrite) }, () => insert("x")));
    expect(store.undoGuests(id, ADA)).toMatchObject({ restored: 0, skipped: 1, changed: false });
    write(ADA, [{ op: "delete", id: "b4" }]);
    expect(store.undoGuests(id, ADA)).toMatchObject({ restored: 1, skipped: 0 });
    expect(texts().slice(0, 3)).toEqual(["b1:a", "b2:b", "b3:c"]);
  });

  it("goes on after an undo, and drops only writes that the person has looked at, the oldest first", () => {
    guest([set("b1", "1")]);
    fill(L.guestKeptBytes);
    expect(store.undoGuests(id, ADA)).toMatchObject({ restored: 1 });
    expect(code(guest([set("b1", "2")]))).toBe("ok");
    guest([set("b2", "2")]);
    store.sawGuests(id, seq());
    guest([set("b3", "2")]);
    expect(rows("document_guest_writes")).toBe(3);
    fill(L.guestKeptBytes);
    guest([insert("new")]);
    expect(rows("document_guest_writes")).toBe(3);
    expect(store.undoGuests(id, ADA)).toMatchObject({ restored: 3 });
    expect(texts()).toEqual(["b1:2", "b2:b", "b3:c"]);
  });
});

describe("guests' writes and those of people and bots", () => {
  it("come from guests and people alone while guests can write: a bot's change, or new title, is refused", () => {
    const before = writeAsBot([set("b1", "bot's")]);
    store.startGuests(id);
    const now = store.get(id);
    expect(code(write(BOT, [set("b1", "again")]))).toBe("guests_editing");
    expect(code(store.write(id, { author: BOT, base: seq(), ops: [], title: "Bot's" }))).toBe("guests_editing");
    expect(store.get(id)).toEqual(now);
    expect(code(write(ADA, [set("b3", "mine")]))).toBe("ok");
    expect(store.undo(before.ok ? before.writeId! : "", ADA)).toMatchObject({ ok: true, restored: 1 });
    const other = store.create({ threadId: "t1", title: "", creator: BOT })!.id;
    expect(code(store.write(other, { author: BOT, base: 0, ops: [insert("x")] }))).toBe("ok");
    store.stopGuests(id);
    expect(code(write(BOT, [set("b1", "again")]))).toBe("ok");
  });

  beforeEach(() => void store.startGuests(id));
  /** As if guests had changed the document this often since. */
  const manyGuests = (changes: number) => raw((db) => db.prepare("UPDATE documents SET seq = seq + ?, guest_changes = guest_changes + ? WHERE id = ?").run(changes, changes, id));

  it("take no room from each other's saves", () => {
    const mine = key("page-of-ada-herself"), base = seq();
    write(ADA, [insert("mine")], { key: mine });
    const theirs = key(), first = guest([insert("theirs")], { key: theirs });
    expect(first).toMatchObject({ ok: true, seq: base + 2, added: ["b5"] });
    for (let i = 0; i < L.keptWriters - 1; i += 1) guest([set("b5", `${i}`)], { guest: "g2" });
    for (let i = 0; i < L.keptWriters - 1; i += 1) write(ADA, [set("b4", `${i}`)]);
    const now = store.get(id, ADA)!;
    expect(now.saves).toEqual([{ key: mine, added: ["b4"] }]);
    expect(write(ADA, [insert("mine")], { key: mine, base })).toMatchObject({ ok: true, added: ["b4"] });
    expect(guest([insert("theirs")], { key: theirs, base: base + 1 })).toMatchObject({ ok: true, seq: base + 2, added: ["b5"] });
    expect(store.get(id)).toEqual({ ...now, saves: undefined });
  });

  it("keep a bot's undo within reach however often guests wrote", () => {
    const bot = writeAsBot([set("b1", "bot's")]);
    manyGuests(L.keptChanges * 2);
    // One more change of a person or bot would put it out of reach.
    raw((db) => db.prepare("UPDATE documents SET seq = seq + ? WHERE id = ?").run(L.keptChanges - 2, id));
    guest([set("b2", "g")]);
    write(ADA, [set("b3", "mine")]);
    expect(store.undo(bot.ok ? bot.writeId! : "", ADA)).toMatchObject({ ok: true, restored: 1 });
  });

  it("work in a file from before them, and a bot's write in it can still be undone", () => {
    const bot = writeAsBot([set("b1", "bot's")]);
    store.close();
    raw((db) => {
      for (const [table, column] of [["documents", "guest_wrote"], ["documents", "guest_writers"], ["documents", "guest_changes"], ["document_writes", "own_seq"]]) db.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
      db.exec("DROP TABLE document_guest_writes; DROP TABLE document_versions");
      db.prepare("UPDATE documents SET seq = ?").run(L.keptChanges);
    });
    store = openDocumentStore(dir, { guestsWrite: true });
    store.startGuests(id);
    expect([code(guest([set("b2", "g")])), code(write(ADA, [set("b3", "mine")]))]).toEqual(["ok", "ok"]);
    expect(store.undo(bot.ok ? bot.writeId! : "", ADA)).toMatchObject({ ok: true, restored: 1 });
    expect(texts()).toEqual(["b1:a", "b2:g", "b3:mine"]);
  });

  it("tell a person who missed a guest's change so, and no guest's save shows up among theirs", () => {
    const base = seq();
    guest([set("b1", "g")]);
    expect(write(ADA, [set("b2", "mine")], { base })).toMatchObject({ ok: true, seen: base });
    expect(store.get(id, ADA)!.saves).toEqual([]);
    expect(code(write(ADA, [set("b1", "mine")], { base }))).toBe("document_changed");
  });
});

describe("the word that a document changed", () => {
  it("comes once each change is saved, for no change that failed, and a listener that fails stops nothing", () => {
    store.close();
    const heard: Array<[string, number | null]> = [];
    let breaks = false;
    store = openDocumentStore(dir, { guestsWrite: true, onChanged: (one) => {
      heard.push([one, store.get(one)?.seq ?? null]);
      if (breaks) throw new Error("no listener");
    } });
    raw((db) => db.exec("CREATE TRIGGER broken BEFORE INSERT ON document_guest_writes BEGIN SELECT RAISE(ABORT, 'broken'); END"));
    store.startGuests(id);
    expect(() => guest([set("b1", "g")])).toThrow("broken");
    expect(store.list("t1")).toHaveLength(1);
    write(ADA, [{ op: "update", id: "gone", set: {} }]);
    store.create({ threadId: "t2", title: "", creator: ADA });
    expect(heard).toEqual([]);
    raw((db) => db.exec("DROP TRIGGER broken"));
    guest([set("b1", "g")]);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    breaks = true;
    const other = store.create({ threadId: "t1", title: "", creator: ADA })!.id;
    expect(code(write(ADA, [set("b2", "mine")]))).toBe("ok");
    store.dropThread("t1");
    warn.mockRestore();
    expect(heard).toEqual([[id, 2], [id, 3], [id, null], [other, null]]);
  });
});

describe("a guest's save", () => {
  beforeEach(() => void store.startGuests(id));

  it("counts once, also after it was undone, and another guest's key is not theirs", () => {
    const one = key(), base = seq();
    guest([insert("g")], { key: one });
    expect(guest([insert("g")], { key: one, base })).toMatchObject({ ok: true, seq: base + 1, added: ["b4"] });
    store.undoGuests(id, ADA);
    guest([insert("g")], { key: one, base });
    expect(texts()).toEqual(["b1:a", "b2:b", "b3:c"]);
    expect(guest([insert("g")], { guest: "g2", key: one })).toMatchObject({ ok: true, added: ["b5"] });
  });

  it("does not write over what the same guest wrote in another tab and this tab has not seen", () => {
    const base = seq(), other = key("another-page-of-g1");
    guest([set("b1", "first tab"), insert("new")], { base });
    for (const ops of [[set("b1", "second tab")], [{ op: "delete", id: "b1" }], [{ op: "move", id: "b1", after: null }]]) expect(code(guest(ops, { key: other, base }))).toBe("document_changed");
    expect(texts()[0]).toBe("b1:first tab");
    expect([code(guest([set("b2", "second tab"), set("b2", "twice")], { key: other, base })), code(guest([set("b1", "second tab")], { key: key("another-page-of-g1") }))]).toEqual(["ok", "ok"]);
  });

  it("is refused once editing has stopped, and in a store that opens again, until editing is on there", () => {
    guest([set("b1", "g")]);
    store.stopGuests(id);
    expect(code(guest([set("b1", "late")]))).toBe("guest_closed");
    store.startGuests(id);
    store.close();
    store = openDocumentStore(dir, { guestsWrite: true });
    expect(code(guest([set("b1", "late")]))).toBe("guest_closed");
    const bare = store.create({ threadId: "t1", title: "", creator: ADA })!.id;
    expect([store.resumeGuests(bare), store.resumeGuests("doc_0000000000000000"), store.resumeGuests(id), code(guest([set("b1", "back")]))]).toEqual([false, false, true, "ok"]);
  });

  it("is refused when it is older than what the document remembers, or came out of order", () => {
    const early = key(), late = key(), base = seq();
    guest([insert("late")], { key: late });
    expect(code(guest([insert("early")], { key: early }))).toBe("late_save");
    expect(code(guest([insert("next")], { base }))).toBe("unseen_save");
    for (let i = 0; i < L.keptWriters; i += 1) guest([set("b4", `${i}`)], { guest: "g2", key: key("page-of-another-guest") });
    expect([code(guest([insert("x")], { key: late, base })), code(guest([insert("x")], { guest: "g3", base }))]).toEqual(["late_save", "late_save"]);
    expect(code(guest([insert("x")], { guest: "g3" }))).toBe("ok");
  });
});

describe("the way in for guests' writes", () => {
  let now = 0;
  let door: ReturnType<typeof createGuestWrites>;
  beforeEach(() => {
    now = 0;
    store.startGuests(id);
    door = createGuestWrites({ store, now: () => now });
  });
  const send = (guest = "g1", input: { base?: unknown; ops?: unknown } = {}) => code(door.write(id, { guest, key: key(), base: seq(), ops: [set("b1", `${count}`)], ...input }));
  const times = (n: number, who?: string) => Array.from({ length: n }, () => send(who)).filter((one) => one === "ok").length;

  it("takes 30 writes a minute from one guest", () => {
    expect([times(L.guestWritesPerMinute + 2), send(), send("g2")]).toEqual([30, "guest_rate", "ok"]);
    now = 59_999;
    expect(send()).toBe("guest_rate");
    now = 60_000;
    expect(send()).toBe("ok");
  });

  it("takes 120 writes a minute for one document, and another document has its own", () => {
    expect(["g1", "g2", "g3", "g4", "g5"].map((who) => times(30, who))).toEqual([30, 30, 30, 30, 0]);
    expect(send("g5")).toBe("guest_rate");
    id = store.create({ threadId: "t1", title: "", creator: ADA })!.id;
    store.startGuests(id);
    expect(send("g5", { ops: [insert("x")] })).toBe("ok");
  });

  it("stays quick and small under many names", () => {
    expect(times(L.guestWritesPerMinute)).toBe(30);
    for (let i = 0; i < 90; i += 1) expect(send(`a${i}`, { ops: [] })).toBe("bad_op");
    const before = performance.now();
    for (let i = 0; i < 20_000; i += 1) door.write(id, { guest: `b${i}`, key: "k", base: 0, ops: [] });
    expect(performance.now() - before).toBeLessThan(2_000);
    now = 60_000;
    expect(send("new")).toBe("ok");
  });

  it("does not let one guest's refused writes stop the others", () => {
    for (let i = 0; i < 200; i += 1) send("g1");
    expect(send("g2")).toBe("ok");
  });

  it("counts a refused write too", () => {
    for (let i = 0; i < 30; i += 1) expect(send("g1", { ops: "x" })).toBe("bad_op");
    expect(send()).toBe("guest_rate");
  });

  it("refuses a large write, and more than 50 ops", () => {
    expect(send("g1", { ops: [insert("x".repeat(L.guestBytes))] })).toBe("too_big");
    const some = (length: number) => ({ ops: Array.from({ length }, () => insert("x")) });
    expect([send("g1", some(51)), send("g1", some(50))]).toEqual(["bad_op", "ok"]);
  });

  it("refuses a base or ops of another shape, and no such write changes the document", () => {
    const before = store.get(id);
    for (const base of ["1", -1, 1.5, null, undefined, seq() + 1]) expect(send("g1", { base })).toBe("bad_seq");
    for (const ops of [null, {}, [], [null], JSON.parse(`${"[".repeat(20_000)}${"]".repeat(20_000)}`)]) expect(send("g1", { ops })).toBe("bad_op");
    expect(store.get(id)).toEqual(before);
  });
});
