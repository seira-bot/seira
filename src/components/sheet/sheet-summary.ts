import { cellAddress, parseCellAddress, type CellPosition, type SheetTab } from "../../../shared/sheet";
import type { CellValue } from "../../../shared/sheet-formula";

export interface CellBox { top: number; bottom: number; left: number; right: number }
export interface SelectionSummary { count: number; numbers: number; sum: number }

export const boxRange = (box: CellBox): string => {
  const from = cellAddress({ row: box.top, col: box.left }), to = cellAddress({ row: box.bottom, col: box.right });
  return `${from}:${to}`;
};
export const inBox = (box: CellBox, at: CellPosition): boolean => at.row >= box.top && at.row <= box.bottom && at.col >= box.left && at.col <= box.right;

/** How many of the selected cells hold something, how many of those are numbers, and the sum of the numbers. */
export function summarize(tab: Pick<SheetTab, "cells">, box: CellBox, value: (address: string) => CellValue, hidden?: (row: number) => boolean): SelectionSummary {
  const summary: SelectionSummary = { count: 0, numbers: 0, sum: 0 };
  for (const [address, cell] of Object.entries(tab.cells)) {
    const at = cell.v === "" ? null : parseCellAddress(address);
    if (!at || !inBox(box, at) || hidden?.(at.row)) continue;
    const result = value(address);
    summary.count++;
    if (typeof result === "number") {
      summary.numbers++;
      summary.sum += result;
    }
  }
  return summary;
}
