import { describe, expect, it } from "vitest";

import { createEvaluator, dropSheetIn, FormulaError, literalValue, renameSheetIn, shiftIn, valueText } from "./sheet-formula.ts";
import type { SheetTab } from "./sheet.ts";

const by = { kind: "person", id: "p" } as const;
function tab(id: string, name: string, cells: Record<string, string>, rows = 100, columns = 26): SheetTab {
  return { id, name, rows, columns, seq: 0, by, cells: Object.fromEntries(Object.entries(cells).map(([address, v]) => [address, { v, seq: 1, by }])) };
}
const values = (tabs: SheetTab[], tabId = tabs[0]!.id) => {
  const evaluator = createEvaluator(tabs, { today: () => Date.UTC(2026, 11, 24) });
  return (address: string) => valueText(evaluator.value(tabId, address));
};

describe("sheet formulas", () => {
  it("reads typed values as numbers, percents, dates, booleans or text", () => {
    expect(literalValue("12")).toBe(12);
    expect(literalValue("-3.5e2")).toBe(-350);
    expect(literalValue("12%")).toBe(0.12);
    expect(literalValue("2026-12-24")).toBe(46380);
    expect(literalValue("true")).toBe(true);
    expect(literalValue("'12")).toBe("12");
    expect(literalValue("hello")).toBe("hello");
    expect(literalValue("")).toBeNull();
  });

  it("computes arithmetic with the usual precedence", () => {
    const v = values([tab("t1", "Sheet1", { A1: "2", A2: "3", B1: "=A1+A2*4", B2: "=(A1+A2)*4", B3: "=-A1^2", B4: "=2^3^2", B5: "=A1&\" items\"", B6: "=50%*A2", B7: "=A1/0", B8: "=A1>A2" })]);
    expect([v("B1"), v("B2"), v("B3"), v("B4"), v("B5"), v("B6"), v("B7"), v("B8")]).toEqual(["14", "20", "4", "512", "2 items", "1.5", "#DIV/0!", "FALSE"]);
  });

  it("runs the listed functions over ranges, skipping text in cells", () => {
    const v = values([tab("t1", "Sheet1", {
      A1: "Item", A2: "apple", A3: "pear", A4: "apple", B1: "Cost", B2: "10", B3: "x", B4: "5.5",
      C1: "=SUM(B2:B4)", C2: "=AVERAGE(B:B)", C3: "=COUNT(B1:B4)", C4: "=COUNTA(A1:A9)", C5: "=SUMIF(A2:A4,\"apple\",B2:B4)",
      C6: "=COUNTIF(B2:B4,\">6\")", C7: "=VLOOKUP(\"pear\",A2:B4,2,FALSE)", C8: "=INDEX(A1:B4,4,2)", C9: "=MATCH(\"pear\",A1:A4,0)",
      D1: "=IF(C1>10,\"big\",\"small\")", D2: "=IFERROR(1/0,\"none\")", D3: "=ROUND(2.345,2)", D4: "=TEXTJOIN(\", \",TRUE,A2:A4)",
      D5: "=UPPER(LEFT(A2,3))", D6: "=YEAR(TODAY())", D7: "=NOPE(1)", D8: "=SUM(", D9: "=MAX(B2:B4)-MIN(B2:B4)",
    })]);
    expect([v("C1"), v("C2"), v("C3"), v("C4"), v("C5"), v("C6"), v("C7"), v("C8"), v("C9")]).toEqual(["15.5", "7.75", "2", "4", "15.5", "1", "x", "5.5", "3"]);
    expect([v("D1"), v("D2"), v("D3"), v("D4"), v("D5"), v("D6"), v("D7"), v("D8"), v("D9")]).toEqual(["big", "none", "2.35", "apple, pear, apple", "APP", "2026", "#NAME?", "#ERROR!", "4.5"]);
  });

  it("reads other tabs by name, quoted or not", () => {
    const v = values([tab("t1", "Sheet1", { A1: "=Data!B2*2", A2: "='My data'!A1+1", A3: "=Gone!A1" }), tab("t2", "Data", { B2: "21" }), tab("t3", "My data", { A1: "4" })]);
    expect([v("A1"), v("A2"), v("A3")]).toEqual(["42", "5", "#REF!"]);
  });

  it("answers #REF! for a loop, short or longer than one reach", () => {
    const loop: Record<string, string> = { A1: "=B1", B1: "=A1" };
    for (let row = 1; row <= 600; row++) loop[`C${row}`] = `=C${row === 600 ? 1 : row + 1}`;
    const v = values([tab("t1", "Sheet1", loop, 1000)]);
    expect(v("A1")).toBe("#REF!");
    expect(v("C1")).toBe("#REF!");
  });

  it("computes a chain of thousands of cells without a deep call stack", () => {
    const cells: Record<string, string> = { A5000: "1" };
    for (let row = 1; row < 5000; row++) cells[`A${row}`] = `=A${row + 1}+1`;
    expect(values([tab("t1", "Sheet1", cells, 5000)])("A1")).toBe("5000");
  });

  it("stops a formula that would take too long with #NUM!", () => {
    const cells: Record<string, string> = {};
    for (let row = 1; row <= 400; row++) cells[`A${row}`] = "=SUMIF(B1:Z5000,\">0\")";
    const evaluator = createEvaluator([tab("t1", "Sheet1", cells, 5000)]);
    const last = Array.from({ length: 400 }, (_, i) => evaluator.value("t1", `A${i + 1}`)).at(-1);
    expect(last).toBeInstanceOf(FormulaError);
    expect(String(last)).toBe("#NUM!");
  });

  it("moves references when rows or columns are inserted or deleted", () => {
    const rows = (formula: string, at: number, count: number) => shiftIn(formula, { here: "Sheet1", tab: "Sheet1", axis: "row", at, count });
    expect(rows("=A1+A5+$B$9", 2, 3)).toBe("=A1+A8+$B$12");
    expect(rows("=SUM(A2:A10)", 4, -2)).toBe("=SUM(A2:A8)");
    expect(rows("=SUM(A2:A10)", 1, -3)).toBe("=SUM(A2:A7)");
    expect(rows("=A3*2", 2, -1)).toBe("=#REF!*2");
    expect(rows("=SUM(A3:A4)", 2, -2)).toBe("=SUM(#REF!)");
    expect(rows("=SUM(B:B)", 0, 5)).toBe("=SUM(B:B)");
    const cols = shiftIn("=SUM(B:D)+Data!C1+C1", { here: "Sheet1", tab: "Sheet1", axis: "col", at: 2, count: 1 });
    expect(cols).toBe("=SUM(B:E)+Data!C1+D1");
    expect(shiftIn("=Data!C1+C1", { here: "Sheet1", tab: "Data", axis: "col", at: 0, count: 2 })).toBe("=Data!E1+C1");
  });

  it("follows a renamed tab and breaks references to a deleted one", () => {
    expect(renameSheetIn("=Data!A1+'data'!B2+A1", "Data", "My data")).toBe("='My data'!A1+'My data'!B2+A1");
    expect(dropSheetIn("=Data!A1+1", "data")).toBe("=#REF!+1");
  });
});
