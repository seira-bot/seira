import { describe, expect, it } from "vitest";

import { FORMULA_FUNCTIONS } from "../../../shared/sheet-formula";
import { cellAddress, type SheetTab } from "../../../shared/sheet";
import en from "../../locales/en.json";
import { closed, hintAt, numbersBeside, usedBoxes } from "./formula-hint";

const by = { kind: "person", id: "p" } as const;
const tab = (rows: string[][]): SheetTab => ({ id: "t1", name: "Costs", rows: 50, columns: 26, seq: 1, by,
  cells: Object.fromEntries(rows.flatMap((row, r) => row.map((v, c) => [cellAddress({ row: r, col: c }), { v, seq: 1, by }]))) });
const at = (text: string, caret = text.length) => hintAt(text, caret);

describe("what helps while a formula is typed", () => {
  it("offers the functions that start with the word before the caret", () => {
    expect(at("=su")).toMatchObject({ names: ["SUM", "SUBSTITUTE", "SUMIF"], from: 1 });
    expect(at("=1+ROUND(a")).toMatchObject({ names: ["AVERAGE", "ABS", "AND", "AVERAGEIF"], from: 9 });
    for (const text of ["su", "=SUM(", "=\"su", "=A1", "=TRUE", "="]) expect(at(text).names).toEqual([]);
    expect(at("=sum(A1)", 3).names).toEqual([]);
  });

  it("names the function the caret is in, and its part", () => {
    expect(at("=IF(A1>2,").call).toEqual({ name: "IF", arg: 1 });
    expect(at("=IF(SUM(A1,B1),(1+2),").call).toEqual({ name: "IF", arg: 2 });
    expect(at("=IF(SUM(A1,").call).toEqual({ name: "SUM", arg: 1 });
    expect(at("=MAX((A1").call).toEqual({ name: "MAX", arg: 0 });
    expect(at("=IF(A1>2,\"Yes")).toMatchObject({ names: [], call: { name: "IF", arg: 1 }, takesCell: false });
    expect(at("=MAX(1)").call).toBeNull();
    expect(at("=NOPE(1").call).toBeNull();
  });

  it("takes a cell only where one fits", () => {
    for (const text of ["=", "=SUM(", "=A1+", "=IF(A1, ", "=-"]) expect(at(text).takesCell, text).toBe(true);
    for (const text of ["", "x", "=A1", "=SUM(A1)", "=5%", "=\"a"]) expect(at(text).takesCell, text).toBe(false);
  });

  it("closes brackets only when that finishes the formula", () => {
    expect(closed("=ROUND(SUM(A1:A3),2")).toBe("=ROUND(SUM(A1:A3),2)");
    expect(closed("=IF(MAX(A1")).toBe("=IF(MAX(A1))");
    for (const text of ["=SUM(A1)", "=SUM(A1+", "=\"(", "(1", "text ("]) expect(closed(text)).toBe(text);
  });

  it("finds the cells of this tab that a formula uses", () => {
    const costs = tab([]), other = { ...tab([]), id: "t2", name: "Rates" };
    expect(usedBoxes("=A1+SUM($B$2:C4)+Rates!D1", costs, costs)).toEqual([{ top: 0, bottom: 0, left: 0, right: 0 }, { top: 1, bottom: 3, left: 1, right: 2 }]);
    expect(usedBoxes("=A1+rates!D1", costs, other)).toEqual([{ top: 0, bottom: 0, left: 3, right: 3 }]);
    expect(usedBoxes("=B:B", costs, costs)).toEqual([{ top: 0, bottom: 49, left: 1, right: 1 }]);
  });

  it("adds the numbers above a cell, or else the ones before it", () => {
    const one = tab([["Item", "Price", "Count"], ["Tea", "4", "2"], ["Milk", "=B2", "3"]]);
    expect(numbersBeside(one, { row: 3, col: 1 })).toBe("B2:B3");
    expect(numbersBeside(one, { row: 1, col: 3 })).toBe("B2:C2");
    expect(numbersBeside(one, { row: 9, col: 9 })).toBeNull();
  });

  it("explains every function that formulas know", () => {
    const words = en as Record<string, string>;
    expect(FORMULA_FUNCTIONS.filter((name) => !words[`sheet.fn.${name}`] || (name !== "TODAY" && !words[`sheet.fn.${name}.args`]))).toEqual([]);
  });
});
