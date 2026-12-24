import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { moveRowIn } from "../../shared/sheet-formula.ts";
import { SHEET_LIMITS, type SheetAuthor, type SheetOp } from "../../shared/sheet.ts";
import { unzipText } from "../testing/zip-fixture.ts";
import { sheetXlsx } from "./export.ts";
import { tabLine } from "./outline.ts";
import { openSheetStore, type SheetStore } from "./store.ts";

const ada: SheetAuthor = { kind: "person", id: "ada" };
const scout: SheetAuthor = { kind: "bot", id: "scout" };
let store: SheetStore;
let id: string;
beforeEach(() => {
  store = openSheetStore(":memory:");
  id = store.create({ threadId: "t", title: "Prices", creator: ada })!.id;
});
afterEach(() => store.close());

const write = (ops: readonly unknown[], author: SheetAuthor = ada, base = store.get(id)!.seq) => store.write(id, { ops, author, base, undo: true });
const done = (ops: readonly unknown[], author: SheetAuthor = ada) => {
  const outcome = write(ops, author);
  if (!outcome.ok) throw new Error(JSON.stringify(outcome));
  return outcome;
};
const set = (at: string, ...values: unknown[][]): SheetOp => ({ op: "set", tab: "t1", at, values });
const first = () => store.get(id)!.tabs[0]!;
const grid = (rows: number, columns: string) => Array.from({ length: rows }, (_, r) => [...columns].map((c) => first().cells[`${c}${r + 1}`]?.v ?? ""));

describe("sort", () => {
  it("orders numbers, then texts, with empty cells last both ways", () => {
    done([set("A1", ["b"], ["10"], [""], ["9"], ["A"], ["item 10"], ["item 9"])]);
    done([{ op: "sort", tab: "t1", range: "A1:A7", by: "A" }]);
    expect(grid(7, "A").flat()).toEqual(["9", "10", "A", "b", "item 9", "item 10", ""]);
    done([{ op: "sort", tab: "t1", range: "A1:A7", by: "A", order: "desc" }]);
    expect(grid(7, "A").flat()).toEqual(["item 10", "item 9", "b", "A", "10", "9", ""]);
  });

  it("sorts by what a formula shows, and keeps each formula and look with its row", () => {
    done([
      set("A1", ["Item", "Price", "Count", "Total"], ["Tea", "4", "5", "=B2*C2+$B$2"], ["Milk", "3", "2", "=B3*C3+SUM(B3:C3)"], ["Jam", "6", "2", "=B4*C4+Sheet1!C4+Rates!A4"]),
      { op: "add_tab", name: "Rates" }, set("F1", ["=SUM(B2:B4)"]), { op: "style", tab: "t1", range: "A2:D2", style: { fill: "green" } },
    ]);
    const before = JSON.stringify(grid(4, "ABCDF"));
    const sorted = done([{ op: "sort", tab: "t1", range: "A2:D4", by: "D" }]);
    expect(grid(4, "ABCD").slice(1)).toEqual([
      ["Milk", "3", "2", "=B2*C2+SUM(B2:C2)"], ["Jam", "6", "2", "=B3*C3+Sheet1!C3+Rates!A4"], ["Tea", "4", "5", "=B4*C4+$B$2"],
    ]);
    expect(first().cells.F1!.v).toBe("=SUM(B2:B4)");
    expect(Object.keys(first().styles!).sort()).toEqual(["A4", "B4", "C4", "D4"]);
    done(sorted.undo!);
    expect(JSON.stringify(grid(4, "ABCDF"))).toBe(before);
    expect(Object.keys(first().styles!).sort()).toEqual(["A2", "B2", "C2", "D2"]);
  });

  it("refuses to move a cell someone else changed since the last read, a bad range, and too many sorts", () => {
    done([set("A1", ["2"], ["1"])]);
    const read = store.get(id)!.seq;
    done([set("A2", ["5"])]);
    expect(write([{ op: "sort", tab: "t1", range: "A1:A2", by: "A" }], scout, read)).toMatchObject({ ok: false, refused: [{ code: "sheet_changed" }] });
    for (const op of [{ range: "A1:A2", by: "B" }, { range: "A1:A999", by: "A" }, { range: "x", by: "A" }, { range: "A1:A2", by: "A", order: "up" }]) {
      expect(write([{ op: "sort", tab: "t1", ...op }], scout)).toMatchObject({ ok: false, refused: [{ code: "bad_op" }] });
    }
    const many = write(Array.from({ length: SHEET_LIMITS.sortsPerWrite + 1 }, () => ({ op: "sort", tab: "t1", range: "A1:A2", by: "A" })), scout);
    expect(many).toMatchObject({ ok: false, refused: [{ code: "too_big" }] });
  });

  it("follows only a reference to its own row", () => {
    const moved = (formula: string) => moveRowIn(formula, { here: "Data", from: 4, to: 1 });
    expect(moved("=A5+A6+A$5+$A5+data!B5+Other!B5")).toBe("=A2+A6+A$5+$A2+data!B2+Other!B5");
    expect(moved("=SUM(B5:D5)&\"A5\"+SUM(B1:B5)+SUM(B:B)")).toBe("=SUM(B2:D2)&\"A5\"+SUM(B1:B5)+SUM(B:B)");
  });
});

describe("rows and columns that stay in view", () => {
  it("are kept, told to a bot, sent to Excel and undone", () => {
    const held = done([{ op: "freeze", tab: "t1", rows: 1 }]);
    done([{ op: "freeze", tab: "t1", columns: 2 }, set("A1", ["x"])]);
    expect(first().frozen).toEqual({ rows: 1, columns: 2 });
    expect(tabLine(first())).toContain("the first 1 rows and 2 columns stay in view");
    expect(unzipText(sheetXlsx(store.get(id)!))["xl/worksheets/sheet1.xml"]).toContain('<pane xSplit="2" ySplit="1" topLeftCell="C2" activePane="bottomRight" state="frozen"/>');
    expect(held.undo).toEqual([{ op: "freeze", tab: "t1", rows: 0, columns: 0 }]);
  });

  it("grow and shrink with the rows among them, and come back with a bot's Undo", () => {
    done([{ op: "freeze", tab: "t1", rows: 2 }]);
    done([{ op: "insert_rows", tab: "t1", at: 2 }, { op: "insert_rows", tab: "t1", at: 9 }]);
    expect(first().frozen).toEqual({ rows: 3 });
    const wrote = done([{ op: "delete_rows", tab: "t1", at: 1, count: 2 }, { op: "freeze", tab: "t1", columns: 1 }], scout);
    expect(first().frozen).toEqual({ rows: 1, columns: 1 });
    expect(store.undoWrite(store.keep(wrote.state, wrote.made)!, ada)).toMatchObject({ ok: true, skipped: 0 });
    expect(first().frozen).toEqual({ rows: 3 });
  });

  it("refuses more than the tab has", () => {
    for (const op of [{ rows: 21 }, { rows: -1 }, { columns: 1.5 }]) expect(write([{ op: "freeze", tab: "t1", ...op }])).toMatchObject({ ok: false, refused: [{ code: "bad_op" }] });
  });
});
