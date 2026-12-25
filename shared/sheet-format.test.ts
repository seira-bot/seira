import { describe, expect, it } from "vitest";

import { FormulaError } from "./sheet-formula.ts";
import { alignsRight, formatCellValue, shownCell } from "./sheet-format.ts";

describe("formatCellValue", () => {
  it("shows text, true/false and errors as they are, and numbers plainly with no format", () => {
    expect(formatCellValue(null, undefined)).toBe("");
    expect(formatCellValue("Rent", { kind: "currency", currency: "IDR" })).toBe("Rent");
    expect(formatCellValue(true, undefined)).toBe("TRUE");
    expect(formatCellValue(new FormulaError("#DIV/0!"), { kind: "number" })).toBe("#DIV/0!");
    expect(formatCellValue(0.1 + 0.2, undefined)).toBe("0.3");
  });

  it("formats numbers, currency, percent and dates in the column's format", () => {
    expect(formatCellValue(1234.5, { kind: "number", decimals: 2 }, "en-US")).toBe("1,234.50");
    expect(formatCellValue(50.5, { kind: "currency", currency: "IDR", decimals: 0 }, "en-US").replace(/\s/g, " ")).toBe("IDR 51");
    expect(formatCellValue(0.125, { kind: "percent", decimals: 1 }, "en-US")).toBe("12.5%");
    expect(formatCellValue(45658, { kind: "date" }, "en-US")).toBe("Jan 1, 2025");
  });

  it("keeps each language's and each column's format apart", () => {
    const shown = (["en-US", "de", "en-US"] as const).flatMap((locale) => [2, 0].map((decimals) => formatCellValue(1234.4, { kind: "number", decimals }, locale)));
    expect(shown).toEqual(["1,234.40", "1,234", "1.234,40", "1.234", "1,234.40", "1,234"]);
  });

  it("shows text columns and plain dates as they were typed", () => {
    expect(shownCell("007", 7, { kind: "text" }, "en-US")).toEqual({ text: "007", value: "007" });
    expect(shownCell("=A1", 7, { kind: "text" }, "en-US")).toEqual({ text: "7", value: 7 });
    expect(shownCell("2025-01-01", 45658, undefined, "en-US")).toEqual({ text: "2025-01-01", value: 45658 });
    expect(shownCell("2025-01-01", 45658, { kind: "date" }, "en-US")).toEqual({ text: "Jan 1, 2025", value: 45658 });
  });

  it("falls back to the plain number when the format can't be shown", () => {
    expect(formatCellValue(12, { kind: "currency", currency: "NOT A CODE" }, "en-US")).toBe("12");
  });

  it("lines up only numbers on the right", () => {
    expect(alignsRight(3)).toBe(true);
    expect(alignsRight("3")).toBe(false);
    expect(alignsRight(null)).toBe(false);
  });
});
