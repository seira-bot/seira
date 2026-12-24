import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { type SheetAuthor, type SheetOp, type SheetState } from "../../shared/sheet.ts";
import { openSheetStore, type SheetStore } from "./store.ts";

const ada: SheetAuthor = { kind: "person", id: "ada" };
const scout: SheetAuthor = { kind: "bot", id: "scout" };
let store: SheetStore;
let id: string;

const write = (author: SheetAuthor, ops: readonly SheetOp[], title?: string) => {
  const outcome = store.write(id, { ops, author, base: store.get(id)!.seq, ...(title ? { title } : {}) });
  if (!outcome.ok) throw new Error(JSON.stringify(outcome));
  return outcome;
};
/** A bot's change as its card keeps it; with `join`, on the card before. */
const bot = (ops: readonly SheetOp[], join?: string, title?: string) => {
  const outcome = write(scout, ops, title);
  return store.keep(outcome.state, outcome.made, join);
};
const set = (at: string, ...values: unknown[][]): SheetOp => ({ op: "set", tab: "t1", at, values });
const shown = (state: SheetState = store.get(id)!) => ({
  title: state.title,
  tabs: state.tabs.map(({ id: tab, name, rows, columns, cells, formats, widths, styles }) => ({
    tab, name, rows, columns, cells: Object.fromEntries(Object.entries(cells).filter(([, cell]) => cell.v !== "").map(([at, cell]) => [at, cell.v])),
    formats: formats ?? {}, widths: widths ?? {}, styles: styles ?? {},
  })),
});
const cell = (at: string) => store.get(id)!.tabs[0]!.cells[at]?.v ?? "";

beforeEach(() => {
  store = openSheetStore(":memory:");
  id = store.create({ threadId: "t", title: "Prices", creator: ada })!.id;
  write(ada, [
    { op: "add_tab", name: "Totals" }, set("A1", ["Item", "Price"], ["Tea", "4"], ["Milk", "3"], ["Sum", "=SUM(B2:B3)"]),
    { op: "set", tab: "t2", at: "A1", values: [["=Sheet1!B4"]] }, { op: "style", tab: "t1", range: "A1:B1", style: { bold: true } },
    { op: "format", tab: "t1", columns: "B", format: { kind: "currency", currency: "USD" } },
  ]);
});
afterEach(() => store.close());

describe("Undo of a bot's change from its card", () => {
  const steps: SheetOp[][] = [
    [set("A2", ["Coffee", "5"]), { op: "style", tab: "t1", range: "A2:B9", style: { fill: "green" } }],
    [{ op: "insert_rows", tab: "t1", at: 2, count: 2 }, set("A2", ["Jam", "2"], ["Bread", "1"]), { op: "width", tab: "t1", column: "A", width: 220 }],
    [{ op: "delete_columns", tab: "t1", at: "A" }, { op: "format", tab: "t1", columns: "A", format: { kind: "percent" } }],
    [{ op: "add_tab", name: "New" }, { op: "delete_tab", tab: "t2" }, { op: "rename_tab", tab: "t1", name: "Costs" }],
    [{ op: "delete_tab", tab: "t3" }, { op: "clear", tab: "t1", range: "A1:Z99" }],
  ];

  it("takes back all that one card shows, however many writes it took", () => {
    const before = shown();
    let card: string | null | undefined;
    for (const ops of steps) {
      card = bot(ops, card ?? undefined, card ? undefined : "Shop");
      expect(card).toMatch(/^shw_/);
    }
    expect(shown()).not.toEqual(before);
    expect(store.undoWrite(card!, ada)).toMatchObject({ ok: true, skipped: 0 });
    expect(shown()).toEqual(before);
    expect(store.undoWrite(card!, ada)).toEqual({ ok: false, code: "already_undone" });
  });

  it("takes back card after card, the newest first", () => {
    const states = [shown()], cards = steps.map((ops) => { const card = bot(ops)!; states.push(shown()); return card; });
    states.pop();
    for (const card of cards.reverse()) {
      expect(store.undoWrite(card, ada)).toMatchObject({ ok: true, skipped: 0 });
      expect(shown()).toEqual(states.pop());
    }
  });

  it("brings back what the card before left, and then what was there before it", () => {
    const first = bot([set("D1", ["a"])])!, second = bot([set("D1", ["b"])])!;
    store.undoWrite(second, ada);
    expect(cell("D1")).toBe("a");
    expect(store.undoWrite(first, ada)).toMatchObject({ ok: true, restored: 1, skipped: 0 });
    expect(cell("D1")).toBe("");
  });

  it("leaves what a person changed since, and counts it", () => {
    const card = bot([set("A2", ["Coffee", "5"], ["Oats", "6"]), { op: "style", tab: "t1", range: "A2:A3", style: { fill: "green" } }], undefined, "Shop")!;
    write(ada, [set("B3", ["7"]), { op: "style", tab: "t1", range: "A3", style: { bold: true } }], "My shop");
    expect(store.undoWrite(card, ada)).toMatchObject({ ok: true, restored: 4, skipped: 3 });
    expect([cell("A2"), cell("B2"), cell("A3"), cell("B3")]).toEqual(["Tea", "4", "Milk", "7"]);
    expect(store.get(id)).toMatchObject({ title: "My shop", tabs: [{ styles: { A3: { bold: true, fill: "green" } } }, {}] });
    expect(store.get(id)!.tabs[0]!.styles!.A2).toBeUndefined();
  });

  it("restores nothing and changes nothing when all of it changed since", () => {
    const card = bot([set("A2", ["Coffee"])])!;
    write(ada, [set("A2", ["Cocoa"])]);
    const seq = store.get(id)!.seq;
    expect(store.undoWrite(card, ada)).toMatchObject({ ok: true, restored: 0, skipped: 1, state: { seq } });
    expect(cell("A2")).toBe("Cocoa");
  });

  it("never deletes a new row, column or tab that someone wrote in or named since", () => {
    const rows = bot([{ op: "insert_rows", tab: "t1", at: 2 }, set("A2", ["Jam"])])!;
    write(ada, [set("C2", ["mine"])]);
    expect(store.undoWrite(rows, ada)).toEqual({ ok: false, code: "sheet_changed" });
    const tab = bot([{ op: "add_tab", name: "New" }])!;
    write(ada, [set("D1", ["=New!A1"])]);
    expect(store.undoWrite(tab, ada)).toEqual({ ok: false, code: "sheet_changed" });
    expect([cell("A2"), cell("C2"), cell("D1")]).toEqual(["Jam", "mine", "=New!A1"]);
  });

  it("still sees whose words an Undo brought back, before an earlier Undo deletes their row", () => {
    const rows = bot([{ op: "insert_rows", tab: "t1", at: 2 }])!;
    write(ada, [set("A2", ["mine"])]);
    const over = bot([set("A2", ["Jam"])])!;
    expect(store.undoWrite(over, ada)).toMatchObject({ ok: true, skipped: 0 });
    expect(store.undoWrite(rows, ada)).toEqual({ ok: false, code: "sheet_changed" });
    expect(cell("A2")).toBe("mine");
  });

  it("takes a new row back when someone wrote elsewhere, and their cell moves with its row", () => {
    const card = bot([{ op: "insert_rows", tab: "t1", at: 2 }, set("A2", ["Jam"])])!;
    write(ada, [set("C5", ["mine"])]);
    expect(store.undoWrite(card, ada)).toMatchObject({ ok: true, skipped: 0 });
    expect([cell("A2"), cell("C4"), cell("B4")]).toEqual(["Tea", "mine", "=SUM(B2:B3)"]);
  });

  it("writes in no cell after someone moved rows, but rows added at the end move nothing", () => {
    const card = bot([set("A2", ["Coffee"])])!, later = bot([set("A3", ["Oats"])])!;
    write(ada, [{ op: "insert_rows", tab: "t1", at: 101, count: 100 }]);
    expect(store.undoWrite(card, ada)).toMatchObject({ ok: true, restored: 1, skipped: 0 });
    write(ada, [{ op: "insert_rows", tab: "t1", at: 1 }]);
    expect(store.undoWrite(later, ada)).toMatchObject({ ok: true, restored: 0, skipped: 1 });
    expect(cell("A4")).toBe("Oats");
  });

  it("joins only writes that follow each other, on a card of this sheet that was not undone", () => {
    const first = bot([set("A2", ["Coffee"])])!;
    write(ada, [set("C1", ["x"])]);
    expect(bot([set("A3", ["Oats"])], first)).toBeNull();
    const next = bot([set("A3", ["Rice"])])!;
    store.undoWrite(next, ada);
    expect(bot([set("A3", ["Rye"])], next)).toBeNull();
    expect(bot([set("A3", ["Rye"])], "shw_none")).toBeNull();
  });

  it("keeps the newest 50 changes, and none of a sheet that is gone", () => {
    const cards = Array.from({ length: 51 }, (_, i) => bot([set("D1", [String(i)])])!);
    expect(cards.map((card) => store.writeOf(card) !== null)).toEqual([false, ...Array(50).fill(true)]);
    store.remove(id);
    expect(store.writeOf(cards[50]!)).toBeNull();
    expect(store.undoWrite(cards[50]!, ada)).toEqual({ ok: false, code: "sheet_not_found" });
  });

  it("joins writes of values, and forgets a cell that ends as it began", () => {
    const before = shown();
    const card = bot([set("A2", ["Coffee", "5"])])!;
    expect(bot([set("A2", ["Tea", "6"]), set("D1", ["Note"]), { op: "style", tab: "t1", range: "D1", style: { fill: "green" } }], card)).toBe(card);
    expect(bot([set("D1", [""], ["Kept"])], card, "Shop")).toBe(card);
    expect(store.undoWrite(card, ada)).toMatchObject({ ok: true, restored: 4, skipped: 0 });
    expect(shown()).toEqual({ ...before, tabs: before.tabs.map((tab, index) => (index ? tab : { ...tab, columns: expect.any(Number) as number })) });
  });

  it("limits the row changes that one card takes back, so that keeping it can't hold up the server", () => {
    const row = (n: number): SheetOp[] => [{ op: "insert_rows", tab: "t1", at: 2, count: 1 }, set("A2", [`Row ${n}`])];
    const before = shown();
    let card = bot(row(0))!, joined = 1;
    for (; joined < 300; joined++) {
      if (bot(row(joined), card) === null) break;
    }
    expect(joined).toBe(100);
    // Its row stays; what one card holds still comes back once that row is gone.
    write(scout, [{ op: "delete_rows", tab: "t1", at: 2, count: 1 }]);
    expect(store.undoWrite(card, ada)).toMatchObject({ ok: false });

    write(scout, [{ op: "delete_rows", tab: "t1", at: 2, count: 100 }]);
    expect(shown()).toEqual(before);
    for (let at = 0; at < 3; at++) {
      write(ada, [{ op: "set", tab: "t2", at: `A${at * 1000 + 2}`, values: Array.from({ length: 1000 }, (_, n) => Array.from({ length: 20 }, (_, c) => `${n} ${c}`)) }]);
    }
    card = bot(row(1))!;
    expect(card).toMatch(/^shw_/);
    expect(bot(row(2), card)).toBeNull();
    expect(bot(Array.from({ length: 10 }, (_, n) => row(n)).flat())).toBeNull();
  });
});
