import { FormulaError, generalNumber, isFormula, serialDate, type CellValue } from "./sheet-formula.ts";
import type { SheetFormat } from "./sheet.ts";

const formats = new Map<string, Intl.NumberFormat | Intl.DateTimeFormat>();

function formatter(format: SheetFormat, locale?: string) {
  const digits = format.decimals;
  const key = `${locale}:${format.kind}:${digits}:${format.currency}`;
  const found = formats.get(key);
  if (found) return found;
  const decimals = digits === undefined ? {} : { minimumFractionDigits: digits, maximumFractionDigits: digits };
  const made = format.kind === "date" ? new Intl.DateTimeFormat(locale, { year: "numeric", month: "short", day: "numeric", timeZone: "UTC" })
    : new Intl.NumberFormat(locale, format.kind === "percent" ? { style: "percent", minimumFractionDigits: digits ?? 0, maximumFractionDigits: digits ?? 2 }
      : format.kind === "currency" ? { style: "currency", currency: format.currency ?? "USD", ...decimals }
      : digits === undefined ? { maximumFractionDigits: 10 } : decimals);
  if (formats.size >= 256) formats.clear();
  formats.set(key, made);
  return made;
}

/** A cell's value as the sheet shows it, in its column's format. Text, true/false and errors show as they are. */
export function formatCellValue(value: CellValue, format: SheetFormat | undefined, locale?: string): string {
  if (value === null) return "";
  if (value instanceof FormulaError) return value.code;
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  if (typeof value === "string") return value;
  if (!format || format.kind === "text") return generalNumber(value);
  try {
    const number = format.kind === "date" ? serialDate(value).getTime() : value;
    if (Number.isNaN(number)) return generalNumber(value);
    return formatter(format, locale).format(number);
  } catch {
    return generalNumber(value);
  }
}

/** A plain text column keeps what was typed. A typed date without a format still reads as a date. */
export function shownCell(typed: string, value: CellValue, format: SheetFormat | undefined, locale?: string) {
  if (format?.kind === "text" && !isFormula(typed)) return { text: typed, value: typed };
  if (!format && typeof value === "number" && /^\d{4}-\d{2}-\d{2}$/.test(typed)) return { text: typed, value };
  return { text: formatCellValue(value, format, locale), value };
}

/** Numbers line up on the right, as in any spreadsheet; the rest on the left. */
export const alignsRight = (value: CellValue): boolean => typeof value === "number";
