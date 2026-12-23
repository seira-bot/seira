import { describe, expect, it } from "vitest";

import { documentMarkdown, documentOutline, type DocumentAuthor } from "../../shared/document.ts";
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
