import { describe, expect, it } from "vitest";

import { DOCUMENT_LIMITS, DOCUMENT_SAVE_KEY_PATTERN, documentMarkdown, documentOutline, documentSaveKey, type DocumentAuthor, type DocumentBlock } from "../../shared/document.ts";
import { openDocumentStore } from "./store.ts";

const BOT: DocumentAuthor = { kind: "bot", id: "mira" };
const ADA: DocumentAuthor = { kind: "person", id: "ada" };

function fresh() {
  const store = openDocumentStore(":memory:", { now: () => 1_000 });
  const doc = store.create({ threadId: "t1", title: "  Launch   plan ", creator: BOT })!;
  return { store, doc };
}

describe("a document", () => {
  it("starts empty with a cleaned title, and takes a batch of inserts in order, after a block or first", () => {
    const { store, doc } = fresh();
    expect(doc).toMatchObject({ title: "Launch plan", seq: 0, blockCount: 0, blocks: [] });
    const first = store.write(doc.id, { author: BOT, base: 0, ops: [
      { op: "insert", block: { type: "heading", text: "Goals", level: 2 } },
      { op: "insert", block: { type: "bullet", text: "Ship **Words**" } },
      { op: "insert", block: { type: "bullet", text: "Then Sheets", indent: 1 } },
    ] });
    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const [heading, ship] = first.state.blocks.map((block) => block.id);
    const second = store.write(doc.id, { author: BOT, base: 1, ops: [
      { op: "insert", after: heading, block: { type: "paragraph", text: "Why it matters." } },
      { op: "insert", after: heading, block: { type: "paragraph", text: "Who it is for." } },
      { op: "insert", after: null, block: { type: "paragraph", text: "Draft." } },
      { op: "update", id: ship, set: { text: "Ship Words" } },
    ] });
    expect(second.ok).toBe(true);
    if (!second.ok) return;
    expect(second.state.blocks.map((block) => block.text)).toEqual(["Draft.", "Goals", "Why it matters.", "Who it is for.", "Ship Words", "Then Sheets"]);
    expect(second).toMatchObject({ changed: [ship] });
    expect(second.added).toHaveLength(3);
    expect(second.state.seq).toBe(2);
    expect(documentMarkdown(second.state)).toBe("# Launch plan\n\nDraft.\n\n## Goals\n\nWhy it matters.\n\nWho it is for.\n\n- Ship Words\n  - Then Sheets\n");
    expect(documentOutline(second.state.blocks).split("\n")[1]).toBe(`${heading} h2: Goals`);
  });

  it("refuses the whole batch when one op is wrong, and changes nothing", () => {
    const { store, doc } = fresh();
    const outcome = store.write(doc.id, { author: BOT, base: 0, ops: [
      { op: "insert", block: { type: "paragraph", text: "ok" } },
      { op: "insert", block: { type: "heading", text: "x", level: 7 } },
      { op: "update", id: "b99", set: { text: "y" } },
      { op: "insert", block: { type: "script", text: "<script>" } },
    ] });
    expect(outcome).toMatchObject({ ok: false, code: "refused" });
    if (outcome.ok || outcome.code !== "refused") return;
    expect(outcome.refused.map((one) => [one.index, one.code])).toEqual([[1, "bad_block"], [2, "block_not_found"], [3, "bad_block"]]);
    expect(store.get(doc.id)).toMatchObject({ seq: 0, blocks: [] });
  });

  it("refuses a change to a block someone else changed after the author's last read, and lets the author change their own", () => {
    const { store, doc } = fresh();
    const made = store.write(doc.id, { author: BOT, base: 0, ops: [{ op: "insert", block: { type: "paragraph", text: "one" } }] });
    if (!made.ok) throw new Error("not written");
    const id = made.state.blocks[0]!.id;
    expect(store.write(doc.id, { author: ADA, base: 1, ops: [{ op: "update", id, set: { text: "one, by Ada" } }] }).ok).toBe(true);
    const stale = store.write(doc.id, { author: BOT, base: 1, ops: [{ op: "delete", id }] });
    expect(stale).toMatchObject({ ok: false, refused: [{ id, code: "document_changed" }] });
    expect(store.write(doc.id, { author: BOT, base: 2, ops: [{ op: "delete", id }] })).toMatchObject({ ok: true, removed: [id] });
    expect(store.write(doc.id, { author: ADA, base: 0, ops: [{ op: "insert", block: { type: "divider" } }] }).ok).toBe(true);
  });

  it("keeps a writer at its old base when someone else wrote after it, so a later write can't skip their change", () => {
    const { store, doc } = fresh();
    const made = store.write(doc.id, { author: BOT, base: 0, ops: [{ op: "insert", block: { type: "paragraph", text: "one" } }, { op: "insert", block: { type: "paragraph", text: "two" } }] });
    if (!made.ok) throw new Error("not written");
    expect(made.seen).toBe(1);
    const [one, two] = made.state.blocks.map((block) => block.id);
    expect(store.write(doc.id, { author: ADA, base: 1, ops: [{ op: "update", id: one, set: { text: "one, by Ada" } }] })).toMatchObject({ ok: true, seen: 2 });
    // The bot writes another block from its old read: allowed, but it is not told it has seen Ada's change.
    const next = store.write(doc.id, { author: BOT, base: 1, ops: [{ op: "update", id: two, set: { text: "two!" } }] });
    expect(next).toMatchObject({ ok: true, seen: 1, state: { seq: 3 } });
    expect(store.write(doc.id, { author: BOT, base: 1, ops: [{ op: "update", id: one, set: { text: "gone" } }] })).toMatchObject({ ok: false, refused: [{ id: one, code: "document_changed" }] });
    expect(store.write(doc.id, { author: BOT, base: 3, ops: [{ op: "update", id: one, set: { text: "read first" } }] })).toMatchObject({ ok: true, seen: 4 });
  });

  it("names a save by its key to its own author only, and counts it once", () => {
    const { store, doc } = fresh();
    const EVE: DocumentAuthor = { kind: "person", id: "eve" }, key = "a-key-of-the-page-1";
    const save = (author: DocumentAuthor, text: string) => store.write(doc.id, { author, base: store.get(doc.id)!.seq, key, ops: [{ op: "insert", block: { type: "paragraph", text } }] });
    const first = save(ADA, "Ada's");
    expect(first).toMatchObject({ ok: true, added: ["b1"] });
    // Someone else with the same key gets a save of their own, and changes nothing in Ada's.
    expect(save(EVE, "Eve's")).toMatchObject({ ok: true, added: ["b2"] });
    expect(store.get(doc.id, ADA)!.saves).toEqual([{ key, added: ["b1"] }]);
    expect(store.get(doc.id, EVE)!.saves).toEqual([{ key, added: ["b2"] }]);
    expect(store.get(doc.id, BOT)!.saves).toEqual([]);
    expect(store.get(doc.id)).not.toHaveProperty("saves");
    expect(JSON.stringify(store.get(doc.id))).not.toContain(key);

    expect(save(ADA, "Ada's")).toMatchObject({ ok: true, added: ["b1"], state: { seq: 2 } });
    expect(store.get(doc.id)!.blocks.map((block) => block.text)).toEqual(["Ada's", "Eve's"]);
  });

  it("keeps the saves of a person and a bot with the same id apart", () => {
    const { store, doc } = fresh();
    const person: DocumentAuthor = { kind: "person", id: BOT.id }, key = "a-key-of-the-page-1";
    const save = (author: DocumentAuthor) => store.write(doc.id, { author, base: store.get(doc.id)!.seq, key, ops: [{ op: "insert", block: { type: "divider" } }] });
    save(BOT);
    expect(store.get(doc.id, person)!.saves).toEqual([]);
    expect(save(person)).toMatchObject({ ok: true, added: ["b2"] });
    expect([store.get(doc.id, BOT)!.saves, store.get(doc.id, person)!.saves]).toEqual([[{ key, added: ["b1"] }], [{ key, added: ["b2"] }]]);
  });

  it("refuses a save that arrives after a later one of the same page, and takes one of another page, person or older app", () => {
    const { store, doc } = fresh();
    const pages = ["0b5cbf4e-6c5f-4f0e-9d43-1f6ab1f7c001", "0b5cbf4e-6c5f-4f0e-9d43-1f6ab1f7c002"] as const;
    const text = () => store.get(doc.id)!.blocks[0]!.text;
    const save = (key: string, words: string, author: DocumentAuthor = ADA, base = store.get(doc.id)!.seq) =>
      store.write(doc.id, { author, base, key, ops: [{ op: "update", id: "b1", set: { text: words } }] });
    store.write(doc.id, { author: ADA, base: 0, ops: [{ op: "insert", block: { type: "paragraph", text: "one" } }] });
    expect(save(documentSaveKey(pages[0], 10), "newer").ok).toBe(true);
    expect(save(documentSaveKey(pages[0], 9), "older", ADA, 1)).toEqual({ ok: false, code: "refused", refused: [expect.objectContaining({ code: "late_save" })] });
    expect([text(), store.get(doc.id)!.seq]).toEqual(["newer", 2]);
    expect(save(documentSaveKey(pages[0], 10), "again")).toMatchObject({ ok: true, state: { seq: 2 } });
    expect(save(documentSaveKey(pages[1], 1), "other tab").ok).toBe(true);
    expect(save(pages[0], "older app").ok).toBe(true);
    expect(save(documentSaveKey(pages[0], 1), "someone else", { kind: "person", id: "grace" }).ok).toBe(true);
    expect(text()).toBe("someone else");
    expect(DOCUMENT_SAVE_KEY_PATTERN.test(documentSaveKey(pages[0], 999_999))).toBe(true);
  });

  it("refuses a save over what the same person wrote in another window meanwhile, but not one of an older app that names no saves", () => {
    const { store, doc } = fresh();
    const pages = ["0b5cbf4e-6c5f-4f0e-9d43-1f6ab1f7c001", "0b5cbf4e-6c5f-4f0e-9d43-1f6ab1f7c002"] as const;
    const save = (words: string, base: number, key?: string) => store.write(doc.id, { author: ADA, base, ...(key ? { key } : {}), ops: [{ op: "update", id: "b1", set: { text: words } }] });
    store.write(doc.id, { author: ADA, base: 0, ops: [{ op: "insert", block: { type: "paragraph", text: "one" } }] });
    expect(save("first window", 1, documentSaveKey(pages[0], 1)).ok).toBe(true);
    expect(save("second window", 1, documentSaveKey(pages[1], 1))).toEqual({ ok: false, code: "refused", refused: [expect.objectContaining({ id: "b1", code: "document_changed" })] });
    expect(store.get(doc.id)!.blocks[0]!.text).toBe("first window");
    expect(save("second window", 2, documentSaveKey(pages[1], 2)).ok).toBe(true);
    expect(save("older app", 1).ok).toBe(true);
  });

  it("refuses a save made without an earlier one of the same page that is in the document, so no block is there twice", () => {
    const { store, doc } = fresh();
    const page = "0b5cbf4e-6c5f-4f0e-9d43-1f6ab1f7c001", other = "0b5cbf4e-6c5f-4f0e-9d43-1f6ab1f7c002";
    const save = (key: string, base: number, author: DocumentAuthor = ADA) => store.write(doc.id, { author, base, key, ops: [{ op: "insert", block: { type: "paragraph", text: key } }] });
    expect(save(documentSaveKey(page, 1), 0).ok).toBe(true);
    expect(save(documentSaveKey(page, 2), 0)).toEqual({ ok: false, code: "refused", refused: [expect.objectContaining({ code: "unseen_save" })] });
    expect(store.get(doc.id)!.seq).toBe(1);
    expect(save(documentSaveKey(page, 3), 1).ok).toBe(true);
    expect(save(documentSaveKey(other, 4), 0).ok).toBe(true);
    expect(save(documentSaveKey(page, 4), 0, { kind: "person", id: "grace" }).ok).toBe(true);
  });

  it("remembers no key of a save with more new blocks than a page sends at once", () => {
    const { store, doc } = fresh();
    const save = (count: number) => store.write(doc.id, { author: ADA, base: store.get(doc.id)!.seq, key: `a-key-for-${count}-blocks`, ops: Array.from({ length: count }, () => ({ op: "insert", block: { type: "divider" } })) });
    expect([save(DOCUMENT_LIMITS.opsPerWrite).ok, save(DOCUMENT_LIMITS.opsPerWrite + 1).ok]).toEqual([true, true]);
    expect(store.get(doc.id, ADA)!.saves!.map((one) => [one.key, one.added.length])).toEqual([["a-key-for-200-blocks", 200]]);
  });

  it("names no save that was refused, and forgets the oldest ones", () => {
    const { store, doc } = fresh();
    const write = (count: number, ops: readonly unknown[]) => store.write(doc.id, { author: ADA, base: store.get(doc.id)!.seq, key: `a-key-of-the-page-${count}`, ops });
    expect(write(0, [{ op: "delete", id: "b9" }]).ok).toBe(false);
    expect(store.get(doc.id, ADA)!.saves).toEqual([]);
    for (let count = 1; count <= 201; count += 1) write(count, []);
    const kept = store.get(doc.id, ADA)!.saves!;
    expect([kept.length, kept[0]!.key, kept.at(-1)!.key]).toEqual([200, "a-key-of-the-page-2", "a-key-of-the-page-201"]);
  });

  it("refuses a base newer than the document, and a rename over someone else's newer title", () => {
    const { store, doc } = fresh();
    expect(store.write(doc.id, { author: BOT, base: 999, ops: [{ op: "insert", block: { type: "paragraph", text: "x" } }] })).toMatchObject({ ok: false, refused: [{ code: "bad_seq" }] });
    expect(store.write(doc.id, { author: ADA, base: 0, ops: [], title: "Ada's title" })).toMatchObject({ ok: true, state: { title: "Ada's title", seq: 1 } });
    expect(store.write(doc.id, { author: BOT, base: 0, ops: [], title: "Bot's title" })).toMatchObject({ ok: false, refused: [{ code: "document_changed" }] });
    expect(store.write(doc.id, { author: ADA, base: 0, ops: [], title: "Ada again" })).toMatchObject({ ok: true });
    expect(store.write(doc.id, { author: BOT, base: 2, ops: [], title: "Bot's title" })).toMatchObject({ ok: true, state: { title: "Bot's title" } });
    // `after` that is not a string is refused, not thrown.
    expect(store.write(doc.id, { author: BOT, base: 3, ops: [{ op: "insert", after: Object.create(null), block: { type: "paragraph", text: "x" } }] })).toMatchObject({ ok: false, refused: [{ code: "block_not_found" }] });
  });

  it("writes a pipe inside a table cell so it can't split the cell", () => {
    expect(documentMarkdown({ title: "T", blocks: [{ id: "b1", seq: 1, by: BOT, type: "table", rows: [["a|b", "c\\"], ["1", "2\r\n3\r4"]] }] }))
      .toBe("# T\n\n| a&#124;b | c\\ |\n| --- | --- |\n| 1 | 2 3 4 |\n");
  });

  it("checks seen against the block's own seq, and refuses a seen above it", () => {
    const { store, doc } = fresh();
    const made = store.write(doc.id, { author: BOT, base: 0, ops: [{ op: "insert", block: { type: "paragraph", text: "one" } }] });
    if (!made.ok) throw new Error("not written");
    const id = made.state.blocks[0]!.id;
    expect(store.write(doc.id, { author: ADA, base: 1, ops: [{ op: "update", id, set: { text: "Ada's" } }] }).ok).toBe(true);
    expect(store.write(doc.id, { author: BOT, base: null, ops: [{ op: "update", id, seen: 999, set: { text: "x" } }] })).toMatchObject({ ok: false, refused: [{ code: "bad_seq" }] });
    expect(store.write(doc.id, { author: BOT, base: null, ops: [{ op: "update", id, seen: 1, set: { text: "x" } }] })).toMatchObject({ ok: false, refused: [{ code: "document_changed" }] });
    expect(store.write(doc.id, { author: BOT, base: null, ops: [{ op: "update", id, seen: 2, set: { text: "after Ada" } }] })).toMatchObject({ ok: true, seen: null });
    expect(store.get(doc.id)?.blocks[0]?.text).toBe("after Ada");
  });

  it("writes each list item as an item of its own, however deep it is", () => {
    const list = (...items: [DocumentBlock["type"], number, string][]) => documentMarkdown({ title: "T", blocks: items.map(([type, indent, text], index) => ({ id: `b${index}`, seq: 1, by: BOT, type, indent, text })) });
    expect(list(["numbered", 0, "a"], ["numbered", 1, "b"], ["numbered", 1, "c"], ["numbered", 0, "d"])).toBe("# T\n\n1. a\n   1. b\n   2. c\n2. d\n");
    expect(list(["bullet", 4, "a"], ["todo", 3, "b\n\nc"], ["bullet", 1, "d"], ["bullet", 2, ""])).toBe("# T\n\n- a\n  - [ ] b\n    \n    c\n  - d\n    - &#32;\n");
    expect(list(["numbered", 0, "\n\na"], ["numbered", 0, "b"])).toBe("# T\n\n1. &#32;\n   \n   a\n2. b\n");
    expect(list(["bullet", 0, "a"], ["numbered", 0, ""], ["numbered", 0, ""])).toBe("# T\n\n- a\n1. &#32;\n2. \n");
  });

  it("fences code so backticks inside can't close it", () => {
    expect(documentMarkdown({ title: "T", blocks: [{ id: "b1", seq: 1, by: BOT, type: "code", text: "a\n```\nb", language: "md" }] })).toBe("# T\n\n````md\na\n```\nb\n````\n");
  });

  it("keeps only the fields a block's type uses, pads a table's rows and moves a block", () => {
    const { store, doc } = fresh();
    const outcome = store.write(doc.id, { author: BOT, base: 0, ops: [
      { op: "insert", block: { type: "paragraph", text: "p", level: 2, checked: true, rows: [["x"]] } },
      { op: "insert", block: { type: "table", rows: [["Name", "Role"], ["Ada"]], text: "ignored" } },
      { op: "insert", block: { type: "todo", text: "call", checked: true, indent: 1 } },
      { op: "insert", block: { type: "code", text: "let a = 1;\r\n", language: "ts" } },
    ] });
    if (!outcome.ok) throw new Error(JSON.stringify(outcome));
    const [p, table, todo, code] = outcome.state.blocks;
    expect([p, table, todo, code].map(({ id: _id, seq: _seq, by: _by, ...rest }) => rest)).toEqual([
      { type: "paragraph", text: "p" },
      { type: "table", rows: [["Name", "Role"], ["Ada", ""]] },
      { type: "todo", text: "call", indent: 1, checked: true },
      { type: "code", text: "let a = 1;\r\n", language: "ts" },
    ]);
    const moved = store.write(doc.id, { author: BOT, base: 1, ops: [{ op: "move", id: code!.id, after: null }, { op: "move", id: p!.id }] });
    if (!moved.ok) throw new Error(JSON.stringify(moved));
    expect(moved.state.blocks.map((block) => block.type)).toEqual(["code", "table", "todo", "paragraph"]);
    expect(store.write(doc.id, { author: BOT, base: 2, ops: [{ op: "move", id: p!.id, after: p!.id }] })).toMatchObject({ ok: false });
  });

  it("caps documents per conversation and the size of a block", () => {
    const store = openDocumentStore(":memory:");
    for (let i = 0; i < 100; i++) expect(store.create({ threadId: "t", title: `d${i}`, creator: BOT })).not.toBeNull();
    expect(store.create({ threadId: "t", title: "one more", creator: BOT })).toBeNull();
    const doc = store.list("t")[0]!;
    expect(store.write(doc.id, { author: BOT, base: 0, ops: [{ op: "insert", block: { type: "paragraph", text: "x".repeat(20_001) } }] })).toMatchObject({ ok: false });
    store.dropThread("t");
    expect(store.list("t")).toEqual([]);
  });
});

describe("pictures in a document", () => {
  const image = (attachment: string, more: Record<string, unknown> = {}) => ({ op: "insert", block: { type: "image", attachment, ...more } });
  const all = () => true;

  it("keeps a picture's name, a plain caption and a width, and reads as one outline line and one Markdown image", () => {
    const { store, doc } = fresh();
    const wrote = store.write(doc.id, { author: BOT, base: 0, pictureOk: all, ops: [image("a-1.png", { text: " Sales\n[Q3] ", width: 60, level: 2 }), image("b.webp", { text: "  " })] });
    expect(wrote.ok && wrote.state.blocks.map(({ id: _id, seq: _seq, by: _by, ...block }) => block)).toEqual([{ type: "image", attachment: "a-1.png", text: "Sales [Q3]", width: 60 }, { type: "image", attachment: "b.webp" }]);
    const { blocks } = store.get(doc.id)!;
    expect(documentOutline(blocks)).toBe("b1 image 60%: Sales [Q3]\nb2 image: ");
    expect(documentMarkdown({ title: "T", blocks })).toBe("# T\n\n![Sales \\[Q3\\]](a-1.png \"This picture is kept in Seira and is not part of this file\")\n\n![Picture](b.webp \"This picture is kept in Seira and is not part of this file\")\n");
    const own = store.write(doc.id, { author: BOT, base: 1, ops: [{ op: "update", id: "b1", set: { width: null, text: "Sales" } }] });
    expect(own.ok && own.state.blocks[0]).toMatchObject({ text: "Sales", attachment: "a-1.png" });
    expect(own.ok && own.state.blocks[0]).not.toHaveProperty("width");
    const text = store.write(doc.id, { author: BOT, base: 2, ops: [{ op: "update", id: "b1", set: { type: "paragraph" } }] });
    expect(text.ok && text.state.blocks[0]).not.toHaveProperty("attachment");
  });

  it("refuses anything but a stored picture's name, a long caption and a width past the page", () => {
    const { store, doc } = fresh();
    for (const block of [{}, { attachment: "https://example.com/a.png" }, { attachment: "../a.png" }, { attachment: "/api/attachments/a.png" }, { attachment: "a.svg" }, { attachment: "a.pdf" }, { attachment: 7 },
      { attachment: "a.png", text: "x".repeat(1_001) }, { attachment: "a.png", width: 0 }, { attachment: "a.png", width: 101 }, { attachment: "a.png", width: "50%" }]) {
      expect(store.write(doc.id, { author: BOT, base: 0, pictureOk: all, ops: [{ op: "insert", block: { type: "image", ...block } }] }), JSON.stringify(block).slice(0, 60)).toMatchObject({ ok: false, refused: [{ code: "bad_block" }] });
    }
    expect(store.write(doc.id, { author: BOT, base: 0, pictureOk: all, ops: Array.from({ length: 101 }, () => image("a.png")) })).toMatchObject({ ok: false, refused: [{ code: "too_big" }] });
    expect(store.pictures()).toEqual([]);
  });

  it("takes only a picture the document keeps or may use, in an insert and in an update", () => {
    const { store, doc } = fresh();
    expect(store.write(doc.id, { author: BOT, base: 0, ops: [image("a.png")] })).toMatchObject({ ok: false, refused: [{ code: "picture_not_found" }] });
    expect(store.addPicture(doc.id, "a.png")).toBe(true);
    expect(store.write(doc.id, { author: BOT, base: 0, ops: [image("a.png")] }).ok).toBe(true);
    const swap = { author: BOT, base: 1, ops: [{ op: "update", id: "b1", set: { attachment: "theirs.png" } }] };
    expect(store.write(doc.id, { ...swap, pictureOk: (name) => name !== "theirs.png" })).toMatchObject({ ok: false, refused: [{ id: "b1", code: "picture_not_found" }] });
    expect(store.get(doc.id)?.blocks[0]?.attachment).toBe("a.png");
    expect(store.addPicture("doc_0000000000000000", "a.png")).toBe(false);
  });

  it("keeps a picture whose block went, for an undo, and gives it up with the last document that has it", () => {
    let released = 0;
    const store = openDocumentStore(":memory:", { onReleased: () => { released++; } });
    const one = store.create({ threadId: "t1", title: "One", creator: ADA })!, two = store.create({ threadId: "t2", title: "Two", creator: ADA })!;
    for (const doc of [one, two]) store.write(doc.id, { author: ADA, base: 0, pictureOk: all, ops: [image("both.png"), image(`${doc.title}.png`)] });
    store.write(one.id, { author: ADA, base: 1, ops: [{ op: "delete", id: "b1" }, { op: "delete", id: "b2" }] });
    expect(store.write(one.id, { author: ADA, base: 2, ops: [image("One.png")] }).ok).toBe(true);
    expect(store.hasPicture("t1", "both.png")).toBe(true);
    expect(store.hasPicture("t1", "Two.png")).toBe(false);
    expect(released).toBe(0);
    expect(store.remove(one.id)).toBe(true);
    expect(store.pendingReleases()).toEqual(["One.png"]);
    expect(store.threadsUsingPicture("One.png")).toEqual(["t1"]);
    expect(store.threadsUsingPicture("both.png")).toEqual(["t2"]);
    store.dropThread("t2");
    expect(store.pendingReleases()).toEqual(["One.png", "Two.png", "both.png"]);
    expect(released).toBe(2);
    store.releaseDone("One.png");
    expect(store.threadsUsingPicture("One.png")).toEqual([]);
  });

  it("gives up the oldest picture no block shows when a document keeps too many", () => {
    const { store, doc } = fresh();
    for (let i = 0; i < DOCUMENT_LIMITS.pictureFiles; i++) store.addPicture(doc.id, `p${i}.png`);
    store.write(doc.id, { author: ADA, base: 0, ops: [image("p0.png")] });
    expect(store.pendingReleases()).toEqual([]);
    store.addPicture(doc.id, "new.png");
    expect(store.pendingReleases()).toEqual(["p1.png"]);
    expect(store.pictures()).toHaveLength(DOCUMENT_LIMITS.pictureFiles);
    expect(store.hasPicture("t1", "p0.png")).toBe(true);
    expect(store.hasPicture("t1", "new.png")).toBe(true);
  });
});
