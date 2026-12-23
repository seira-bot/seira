import { FormulaError, generalNumber, serialDate, type CellValue } from "./sheet-formula.ts";
import type { SheetFormat } from "./sheet.ts";

/** A cell's value as the sheet shows it, in its column's format. Text, true/false and errors show as they are. */
export function formatCellValue(value: CellValue, format: SheetFormat | undefined, locale?: string): string {
  if (value === null) return "";
  if (value instanceof FormulaError) return value.code;
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "string") return value;
  if (!format || format.kind === "text") return generalNumber(value);
  const digits = format.decimals;
  try {
    if (format.kind === "date") {
      const date = serialDate(value);
      if (Number.isNaN(date.getTime())) return generalNumber(value);
      return new Intl.DateTimeFormat(locale, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" }).format(date);
    }
    if (format.kind === "percent") return new Intl.NumberFormat(locale, { style: "percent", minimumFractionDigits: digits ?? 0, maximumFractionDigits: digits ?? 2 }).format(value);
    if (format.kind === "currency") {
      return new Intl.NumberFormat(locale, { style: "currency", currency: format.currency ?? "USD", ...(digits !== undefined ? { minimumFractionDigits: digits, maximumFractionDigits: digits } : {}) }).format(value);
    }
    return new Intl.NumberFormat(locale, digits !== undefined ? { minimumFractionDigits: digits, maximumFractionDigits: digits } : { maximumFractionDigits: 10 }).format(value);
  } catch {
    return generalNumber(value);
  }
}

/** Numbers line up on the right, as in any spreadsheet; the rest on the left. */
export const alignsRight = (value: CellValue): boolean => typeof value === "number";
