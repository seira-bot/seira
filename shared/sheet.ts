export type { SheetCardData, SheetFrame, SheetMessageFields } from "../packages/phone-protocol/src/sheet.ts";
import type { DocumentAuthor } from "./document.ts";

// A spreadsheet that bots and people fill together in a conversation: a few tabs of cells, each cell holding what was
// typed (a value, or a formula that starts with "="). Bots change it with ops through the `sheet` tool; the person
// edits it beside the chat. Formula values are computed where they are shown, by shared/sheet-formula.ts.

export const SHEET_ID_PATTERN = /^sht_[0-9a-z]{16}$/;
export const SHEET_TAB_ID_PATTERN = /^t[0-9a-z]{1,8}$/;

export const SHEET_LIMITS = {
  title: 120,
  tabs: 20,
  tabName: 60,
  rows: 5_000,
  columns: 200,
  /** Filled cells in one sheet, every tab counted. */
  cells: 100_000,
  /** Characters of what one cell holds. */
  cell: 5_000,
  /** The whole sheet, as JSON. */
  bytes: 8_000_000,
  opsPerWrite: 200,
  /** Cells one write may fill or clear. */
  cellsPerWrite: 20_000,
  /** Cleared cells one sheet keeps, newest first, so a write from before the clear is refused. */
  cleared: 20_000,
  /** Cells one sheet styles (bold, fill or alignment). */
  styled: 20_000,
  /** Filled cells one read shows. */
  readCells: 1_500,
  /** Sheets in one conversation. */
  perThread: 100,
  width: { min: 40, max: 800 },
  /** Rows and columns a tab can keep in view while it scrolls. */
  frozen: { rows: 20, columns: 10 },
  sortsPerWrite: 5,
} as const;

export type SheetAuthor = DocumentAuthor;

export const SHEET_FORMATS = ["text", "number", "currency", "percent", "date"] as const;
export interface SheetFormat {
  kind: (typeof SHEET_FORMATS)[number];
  /** Digits after the point, 0 to 6. */
  decimals?: number;
  /** A currency's ISO code, such as IDR or USD. */
  currency?: string;
}

export const SHEET_FILLS = ["gray", "yellow", "orange", "pink", "green", "blue", "purple"] as const;
export type SheetFill = (typeof SHEET_FILLS)[number];
export const SHEET_ALIGNS = ["left", "center", "right"] as const;
/** How one cell looks, apart from its column's number format. A field that is not there keeps the default look. */
export interface SheetStyle {
  bold?: true;
  fill?: SheetFill;
  align?: (typeof SHEET_ALIGNS)[number];
}
/** A change to a style: null takes that part away. */
export interface SheetStylePatch { bold?: boolean | null; fill?: SheetFill | null; align?: SheetStyle["align"] | null }

export interface SheetCell {
  /** What was typed: a value, or a formula that starts with "=". Empty for a cell someone cleared: it stays for a while
   * with who cleared it, so a write from before can't fill it again unseen. */
  v: string;
  /** The sheet change that last wrote this cell. */
  seq: number;
  by: SheetAuthor;
  /** The change the value comes from, when a later Undo brought it back. */
  from?: number;
}

export interface SheetTab {
  id: string;
  name: string;
  rows: number;
  columns: number;
  /** Filled cells by address, such as "B12". */
  cells: Record<string, SheetCell>;
  /** Column formats by column letter. */
  formats?: Record<string, SheetFormat>;
  /** Column widths in pixels by column letter. */
  widths?: Record<string, number>;
  /** Styled cells by address. A cell can have a style and hold nothing. */
  styles?: Record<string, SheetStyle>;
  /** Rows from the top and columns from the start that stay in view while the rest scrolls. */
  frozen?: { rows?: number; columns?: number };
  /** The change that last renamed, added or removed rows or columns of this tab, and its author. */
  seq: number;
  by: SheetAuthor;
  /** The change that last moved cells of this tab to other addresses. */
  moved?: number;
}

export interface SheetSummary {
  id: string;
  threadId: string;
  title: string;
  /** Goes up by one with every change. */
  seq: number;
  tabCount: number;
  createdBy: SheetAuthor;
  createdAt: number;
  updatedAt: number;
}

export interface SheetState extends SheetSummary {
  tabs: SheetTab[];
}

/** One change. `tab` is a tab's id. `at` and `range` are A1 addresses. `seen` is the newest seq of the cells as the writer
 * read them, checked in place of the write's base. */
export type SheetOp =
  | { op: "set"; tab: string; at: string; values: unknown[][]; seen?: number }
  | { op: "set"; tab: string; cells: Record<string, string>; seen?: number }
  | { op: "clear"; tab: string; range: string; seen?: number }
  | { op: "style"; tab: string; range: string; style: SheetStylePatch | null }
  /** Each address gets exactly this style, or none. */
  | { op: "style"; tab: string; cells: Record<string, SheetStyle | null> }
  /** `id` and `index` bring back a deleted tab of this sheet under the id and place it had. */
  | { op: "add_tab"; name?: string; rows?: number; columns?: number; id?: string; index?: number }
  | { op: "rename_tab"; tab: string; name: string }
  | { op: "delete_tab"; tab: string }
  | { op: "insert_rows"; tab: string; at: number; count?: number }
  | { op: "delete_rows"; tab: string; at: number; count?: number }
  | { op: "insert_columns"; tab: string; at: string; count?: number }
  | { op: "delete_columns"; tab: string; at: string; count?: number }
  | { op: "format"; tab: string; columns: string; format: SheetFormat | null }
  | { op: "width"; tab: string; column: string; width: number | null }
  /** Puts the rows of `range` in the order of its column `by`. Empty cells go last. */
  | { op: "sort"; tab: string; range: string; by: string; order?: "asc" | "desc"; seen?: number }
  /** Keeps this many rows from the top, or columns from the start, in view. 0 for none. */
  | { op: "freeze"; tab: string; rows?: number; columns?: number };

/** 0 is A, 25 is Z, 26 is AA. */
export function columnName(index: number): string {
  let name = "";
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

/** A is 0. Null for anything that is not a column name. */
export function columnIndex(name: string): number | null {
  if (!/^[A-Za-z]{1,3}$/.test(name)) return null;
  let index = 0;
  for (const char of name.toUpperCase()) index = index * 26 + (char.charCodeAt(0) - 64);
  return index - 1;
}

/** A cell's address as zero-based row and column. */
export interface CellPosition { row: number; col: number }

export function cellAddress(position: CellPosition): string {
  return `${columnName(position.col)}${position.row + 1}`;
}

export function parseCellAddress(address: string): CellPosition | null {
  const match = /^\$?([A-Za-z]{1,3})\$?([1-9][0-9]{0,6})$/.exec(address.trim());
  if (!match) return null;
  return { col: columnIndex(match[1]!)!, row: Number(match[2]) - 1 };
}

/** "B2:D9", one cell "B2", or whole columns "B:D". Columns without rows reach `rows`. */
export function parseCellRange(range: string, rows: number): { from: CellPosition; to: CellPosition } | null {
  const [start, end = start] = range.trim().split(":");
  const whole = /^\$?[A-Za-z]{1,3}$/;
  if (whole.test(start ?? "") && whole.test(end ?? "")) {
    const a = columnIndex(start!.replace("$", "")), b = columnIndex(end!.replace("$", ""));
    if (a === null || b === null) return null;
    return { from: { row: 0, col: Math.min(a, b) }, to: { row: Math.max(0, rows - 1), col: Math.max(a, b) } };
  }
  const a = parseCellAddress(start ?? ""), b = parseCellAddress(end ?? "");
  if (!a || !b) return null;
  return { from: { row: Math.min(a.row, b.row), col: Math.min(a.col, b.col) }, to: { row: Math.max(a.row, b.row), col: Math.max(a.col, b.col) } };
}

/** What a cell holds as typed, from a value a bot sent: text as it is, a number or true/false written out. */
export function cellInput(value: unknown): string | null {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number") return Number.isFinite(value) ? String(value) : null;
  if (typeof value === "boolean") return value ? "TRUE" : "FALSE";
  return null;
}

/** The used part of a tab: the last row and column that hold something, or -1 when it is empty. */
export function usedRange(tab: Pick<SheetTab, "cells">): CellPosition {
  let row = -1, col = -1;
  for (const [address, cell] of Object.entries(tab.cells)) {
    const at = cell.v === "" ? null : parseCellAddress(address);
    if (!at) continue;
    if (at.row > row) row = at.row;
    if (at.col > col) col = at.col;
  }
  return { row, col };
}

/** A CSV field: quoted when it holds a comma, a quote or a line break. Security: a field that a spreadsheet would read
 * as a formula (it starts with = + - @, a tab or a return) is prefixed with ' to stay text, unless it is a plain number. */
export function csvField(text: string): string {
  const safe = /^[=+\-@\t\r]/.test(text) && !/^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][-+]?\d+)?$/.test(text) ? `'${text}` : text;
  return /[",\r\n]/.test(safe) ? `"${safe.replace(/"/g, '""')}"` : safe;
}

/** How many cells of a tab hold something; cleared cells don't count. */
export const filledCount = (tab: Pick<SheetTab, "cells">): number => {
  let n = 0;
  for (const cell of Object.values(tab.cells)) if (cell.v !== "") n++;
  return n;
};
