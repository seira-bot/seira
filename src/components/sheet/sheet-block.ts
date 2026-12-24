import { isFormula, literalValue } from "../../../shared/sheet-formula";
import { cellAddress, parseCellAddress, type CellPosition, type SheetTab } from "../../../shared/sheet";
import type { CellBox } from "./sheet-summary";

type Tab = Pick<SheetTab, "cells" | "styles" | "frozen" | "rows" | "columns">;

/** The table around a cell: the filled cells that touch, up to the first empty row and column on each side. Null on an
 * empty spot. */
export function blockAt(tab: Tab, at: CellPosition): CellBox | null {
  const filled = Object.entries(tab.cells).flatMap(([address, cell]) => (cell.v === "" ? [] : [parseCellAddress(address)!]));
  const box: CellBox = { top: at.row, bottom: at.row, left: at.col, right: at.col };
  const near = (p: CellPosition) => p.row >= box.top - 1 && p.row <= box.bottom + 1 && p.col >= box.left - 1 && p.col <= box.right + 1;
  let left = filled, found = false;
  for (;;) {
    const touching = left.filter(near);
    if (!touching.length) return found ? box : null;
    found = true;
    for (const p of touching) {
      box.top = Math.min(box.top, p.row); box.bottom = Math.max(box.bottom, p.row);
      box.left = Math.min(box.left, p.col); box.right = Math.max(box.right, p.col);
    }
    left = left.filter((p) => p.row < box.top || p.row > box.bottom || p.col < box.left || p.col > box.right);
  }
}

const rawRow = (tab: Tab, box: CellBox, row: number) =>
  Array.from({ length: box.right - box.left + 1 }, (_, i) => tab.cells[cellAddress({ row, col: box.left + i })]?.v ?? "");
const bold = (tab: Tab, box: CellBox, row: number) =>
  Array.from({ length: box.right - box.left + 1 }, (_, i) => cellAddress({ row, col: box.left + i })).filter((address) => tab.cells[address]?.v).every((address) => tab.styles?.[address]?.bold);
const isText = (raw: string) => raw !== "" && !isFormula(raw) && typeof literalValue(raw) === "string";
/** A formula over cells of more than one row, as a total has. */
const spansRows = (raw: string) => isFormula(raw) && [...raw.matchAll(/\$?[A-Za-z]{1,3}\$?([0-9]+):\$?[A-Za-z]{1,3}\$?([0-9]+)/g)].some((m) => m[1] !== m[2]);

/** How many rows at the top of a table name its columns: the rows kept in view, or one row of texts that is bold or has
 * something else than text below it. */
export function headerRows(tab: Tab, box: CellBox): number {
  const held = (tab.frozen?.rows ?? 0) - box.top;
  if (held > 0) return Math.min(held, box.bottom - box.top + 1);
  if (box.top === box.bottom) return 0;
  const first = rawRow(tab, box, box.top), second = rawRow(tab, box, box.top + 1);
  if (!first.every((raw) => raw === "" || isText(raw))) return 0;
  return bold(tab, box, box.top) || first.some((raw, i) => isText(raw) && second[i] !== "" && !isText(second[i]!)) ? 1 : 0;
}

/** Whether a row of the table is one of totals over the rows above it. */
export const isTotals = (tab: Tab, box: CellBox, row: number): boolean => rawRow(tab, box, row).some(spansRows);

/** The rows of the table around `at` that a sort moves: not its header, and not a last row of totals. Null when fewer than
 * two rows are left. */
export function sortBox(tab: Tab, at: CellPosition): CellBox | null {
  const box = blockAt(tab, at);
  if (!box) return null;
  const top = box.top + headerRows(tab, box);
  const bottom = isTotals(tab, box, box.bottom) ? box.bottom - 1 : box.bottom;
  return bottom > top ? { ...box, top, bottom } : null;
}
