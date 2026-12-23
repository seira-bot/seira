import { describe, expect, it } from "vitest";

import { FormulaError } from "./sheet-formula.ts";
import { alignsRight, formatCellValue } from "./sheet-format.ts";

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

  it("falls back to the plain number when the format can't be shown", () => {
    expect(formatCellValue(12, { kind: "currency", currency: "NOT A CODE" }, "en-US")).toBe("12");
  });

  it("lines up only numbers on the right", () => {
    expect(alignsRight(3)).toBe(true);
    expect(alignsRight("3")).toBe(false);
    expect(alignsRight(null)).toBe(false);
  });
});
