import { expect, it } from "vitest";

import { cellAddress, type SheetTab } from "../../../shared/sheet";
import { blockAt, headerRows, sortBox } from "./sheet-block";

const by = { kind: "person", id: "p" } as const;
const tab = (rows: string[][], extra: Partial<SheetTab> = {}): SheetTab => ({
  id: "t1", name: "S", rows: 100, columns: 26, seq: 1, by, ...extra,
  cells: Object.fromEntries(rows.flatMap((row, r) => row.flatMap((v, c) => (v ? [[cellAddress({ row: r, col: c }), { v, seq: 1, by }]] : [])))),
});

it("finds the table around a cell, past an empty cell in it but not past an empty row or column", () => {
  const one = tab([["Item", "Price", "", "Note"], ["Tea", "", "", "x"], ["Milk", "3"], [], ["Other", "9"]]);
  expect(blockAt(one, { row: 1, col: 1 })).toEqual({ top: 0, bottom: 2, left: 0, right: 1 });
  expect(blockAt(one, { row: 4, col: 0 })).toEqual({ top: 4, bottom: 4, left: 0, right: 1 });
  expect(blockAt(one, { row: 20, col: 9 })).toBeNull();
});

it("leaves the header and a last row of totals out of a sort", () => {
  const rows = [["Item", "Price"], ["Tea", "4"], ["Milk", "3"], ["Sum", "=SUM(B2:B3)"]];
  expect(sortBox(tab(rows), { row: 1, col: 0 })).toEqual({ top: 1, bottom: 2, left: 0, right: 1 });
  expect(sortBox(tab(rows.slice(0, 2)), { row: 1, col: 0 })).toBeNull();
  // A formula within one row is not a total.
  expect(sortBox(tab([["Tea", "4", "=SUM(A1:B1)"], ["Milk", "3", "=SUM(A2:B2)"]]), { row: 0, col: 0 })).toMatchObject({ top: 0, bottom: 1 });
});

it("takes a first row for a header when it is kept in view, bold, or text above something else", () => {
  const names = [["Ada", "Paris"], ["Bo", "Oslo"], ["Cy", "Rome"]], box = { top: 0, bottom: 2, left: 0, right: 1 };
  expect(headerRows(tab(names), box)).toBe(0);
  expect(headerRows(tab(names, { frozen: { rows: 2 } }), box)).toBe(2);
  expect(headerRows(tab(names, { styles: { A1: { bold: true }, B1: { bold: true } } }), box)).toBe(1);
  expect(headerRows(tab([["Item", "Price"], ["Tea", "4"], ["", ""]]), box)).toBe(1);
  expect(headerRows(tab([["Tea", "4"], ["Milk", "3"], ["", ""]]), box)).toBe(0);
});
