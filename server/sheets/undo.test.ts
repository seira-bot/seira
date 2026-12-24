import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { SHEET_LIMITS, type SheetAuthor, type SheetOp, type SheetState } from "../../shared/sheet.ts";
import { openSheetStore, type SheetStore } from "./store.ts";

const ada: SheetAuthor = { kind: "person", id: "ada" };
const scout: SheetAuthor = { kind: "bot", id: "scout" };
let store: SheetStore;
let sheet: SheetState;
beforeEach(() => {
  store = openSheetStore(":memory:");
  sheet = store.create({ threadId: "t", title: "Prices", creator: ada })!;
});
afterEach(() => store.close());

const write = (ops: readonly unknown[], options: { author?: SheetAuthor; base?: number } = {}) => {
  const outcome = store.write(sheet.id, { ops, author: options.author ?? ada, base: options.base ?? store.get(sheet.id)!.seq, undo: true });
  if (!outcome.ok) throw new Error(JSON.stringify(outcome));
  return outcome;
};
/** What the sheet shows: no change numbers, authors, emptied cells or empty maps. */
const shown = () => store.get(sheet.id)!.tabs.map(({ id, name, rows, columns, cells, formats, widths, styles }) => ({
  id, name, rows, columns, cells: Object.fromEntries(Object.entries(cells).filter(([, cell]) => cell.v !== "").map(([at, cell]) => [at, cell.v])),
  formats: formats ?? {}, widths: widths ?? {}, styles: styles ?? {},
}));

const steps: Record<string, SheetOp[]> = {
  "typed cells": [{ op: "set", tab: "t1", at: "A2", values: [["changed", "=B3*2"], ["", "7"]] }],
  "a cleared block": [{ op: "clear", tab: "t1", range: "A1:C9" }],
  "an inserted row": [{ op: "insert_rows", tab: "t1", at: 2, count: 3 }],
  "deleted rows with their cells, looks and the formulas that named them": [{ op: "delete_rows", tab: "t1", at: 2, count: 2 }],
  "a deleted column with its format and width": [{ op: "delete_columns", tab: "t1", at: "B" }],
  "an added tab": [{ op: "add_tab", name: "New" }],
  "a deleted tab, in its place": [{ op: "delete_tab", tab: "t1" }],
  "a renamed tab": [{ op: "rename_tab", tab: "t1", name: "Q1 plan" }],
  "formats and widths": [{ op: "format", tab: "t1", columns: "B:D", format: { kind: "percent" } }, { op: "width", tab: "t1", column: "B", width: 300 }, { op: "width", tab: "t1", column: "C", width: 90 }],
  "looks": [{ op: "style", tab: "t1", range: "A1:C2", style: { bold: null, fill: "blue" } }],
  "many steps in one change": [
    { op: "delete_rows", tab: "t1", at: 1 }, { op: "set", tab: "t1", at: "A1", values: [["x"]] }, { op: "rename_tab", tab: "t2", name: "Costs" },
    { op: "insert_columns", tab: "t1", at: "A", count: 2 }, { op: "delete_tab", tab: "t2" }, { op: "add_tab" },
  ],
};

describe("undo of a sheet change", () => {
  beforeEach(() => {
    write([
      { op: "add_tab", name: "Totals" },
      { op: "set", tab: "t1", at: "A1", values: [["Item", "Price", "Tax"], ["Tea", "4", "=B2*0.1"], ["Milk", "3", "=B3*0.1"], ["Sum", "=SUM(B2:B3)", "=B4+C2"]] },
      { op: "set", tab: "t2", at: "A1", values: [["=Sheet1!B4", "=SUM(Sheet1!B2:B3)", "=Sheet1!C2"]] },
      { op: "format", tab: "t1", columns: "B", format: { kind: "currency", currency: "USD" } },
      { op: "width", tab: "t1", column: "B", width: 140 },
      { op: "style", tab: "t1", range: "A1:C1", style: { bold: true, fill: "gray" } },
      { op: "style", tab: "t1", range: "B3", style: { align: "center" } },
    ]);
  });

  for (const [name, ops] of Object.entries(steps)) {
    it(`takes back and makes again: ${name}`, () => {
      const before = shown();
      const change = write(ops);
      const after = shown();
      expect(after).not.toEqual(before);
      const undone = write(change.undo!, { base: change.state.seq });
      expect(shown()).toEqual(before);
      const redone = write(undone.undo!, { base: undone.state.seq });
      expect(shown()).toEqual(after);
      write(redone.undo!, { base: redone.state.seq });
      expect(shown()).toEqual(before);
    });
  }

  it("never takes back over a cell a bot changed since", () => {
    const change = write([{ op: "set", tab: "t1", at: "B2", values: [["5"]] }]);
    write([{ op: "set", tab: "t1", at: "B2", values: [["6"]] }], { author: scout });
    expect(store.write(sheet.id, { ops: change.undo!, author: ada, base: change.state.seq })).toMatchObject({ ok: false, refused: [{ code: "sheet_changed" }] });
    expect(store.get(sheet.id)!.tabs[0]!.cells.B2!.v).toBe("6");
  });

  it("brings a tab back only under an id this sheet had, and not twice", () => {
    for (const id of ["t1", "t01", "t0", "t9", "x1", "__proto__"]) {
      expect(store.write(sheet.id, { ops: [{ op: "add_tab", id }], author: ada, base: store.get(sheet.id)!.seq })).toMatchObject({ ok: false, refused: [{ code: "bad_op" }] });
    }
  });
});

describe("styles", () => {
  it("changes only the named part, and drops a style with nothing left", () => {
    write([{ op: "style", tab: "t1", range: "A1", style: { bold: true, fill: "green" } }, { op: "style", tab: "t1", range: "A1", style: { fill: null, align: "right" } }]);
    expect(store.get(sheet.id)!.tabs[0]!.styles).toEqual({ A1: { bold: true, align: "right" } });
    write([{ op: "style", tab: "t1", range: "A1", style: null }]);
    expect(store.get(sheet.id)!.tabs[0]!.styles).toEqual({});
  });

  it("refuses unknown looks and too many styled cells", () => {
    const refused = (op: unknown, base = store.get(sheet.id)!.seq) => store.write(sheet.id, { ops: [op], author: scout, base });
    for (const style of [{ fill: "url(x)" }, { align: "top" }, { italic: true }, "bold"]) expect(refused({ op: "style", tab: "t1", range: "A1", style })).toMatchObject({ ok: false, refused: [{ code: "bad_op" }] });
    expect(refused({ op: "style", tab: "t1", cells: { "A1:B2": { bold: true } } })).toMatchObject({ ok: false, refused: [{ code: "bad_op" }] });
    expect(refused({ op: "style", tab: "t1", range: `A1:E${SHEET_LIMITS.rows}`, style: { bold: true } })).toMatchObject({ ok: false, refused: [{ code: "too_big" }] });
    write([{ op: "style", tab: "t1", range: `A1:D${SHEET_LIMITS.rows}`, style: { bold: true } }]);
    expect(refused({ op: "style", tab: "t1", range: "E1", style: { bold: true } })).toMatchObject({ ok: false, refused: [{ code: "too_big" }] });
  });

  it("counts the styled cells of the whole write, so a batch of large ranges ends at once", () => {
    const ops = Array.from({ length: 200 }, () => ({ op: "style", tab: "t1", range: `A1:D${SHEET_LIMITS.rows}`, style: { bold: true } }));
    const started = performance.now();
    const outcome = store.write(sheet.id, { ops, author: scout, base: store.get(sheet.id)!.seq });
    expect(outcome).toMatchObject({ ok: false });
    expect(outcome.ok === false && outcome.code === "refused" ? outcome.refused.map((one) => one.code) : []).toEqual(Array(199).fill("too_big"));
    expect(performance.now() - started).toBeLessThan(3_000);
  });

  it("refuses a seen newer than anything in the tab, as for any other change of a tab", () => {
    write([{ op: "add_tab" }]);
    const now = store.get(sheet.id)!;
    expect(now.tabs[0]!.seq).toBeLessThan(now.seq);
    expect(store.write(sheet.id, { ops: [{ op: "style", tab: "t1", range: "A1", style: { bold: true }, seen: now.seq }], author: scout, base: null })).toMatchObject({ ok: false, refused: [{ code: "bad_seq" }] });
  });

  it("does not block a bot's next write to the cells", () => {
    const read = store.get(sheet.id)!.seq;
    write([{ op: "style", tab: "t1", range: "A1", style: { bold: true } }]);
    expect(store.write(sheet.id, { ops: [{ op: "set", tab: "t1", at: "A1", values: [["x"]] }], author: scout, base: read }).ok).toBe(true);
  });
});
