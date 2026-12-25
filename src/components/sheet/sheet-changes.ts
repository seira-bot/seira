import { parseCellAddress, type CellPosition, type SheetCell, type SheetState } from "../../../shared/sheet";

/** A place in a sheet. */
export interface SheetPlace { tab: string; at: CellPosition }

/** Whether a bot changed the cell after change `since`. */
export const changedByBot = (cell: SheetCell | undefined, since: number | undefined): boolean =>
  since !== undefined && cell !== undefined && cell.seq > since && cell.by.kind === "bot";

/** The next cell that a bot changed after `since`, in the order of tabs, rows and columns, and round from the last to the
 * first. With `here`, the place itself counts too. */
export function nextChange(sheet: SheetState, since: number | undefined, from: SheetPlace, direction: 1 | -1, here = false): SheetPlace | null {
  const start = sheet.tabs.findIndex((tab) => tab.id === from.tab);
  const order = (a: CellPosition, b: CellPosition) => direction * (a.row - b.row || a.col - b.col);
  for (let step = 0; step <= sheet.tabs.length; step++) {
    const tab = sheet.tabs[(start + direction * step + 2 * sheet.tabs.length) % sheet.tabs.length]!;
    let next: CellPosition | null = null;
    for (const [address, cell] of Object.entries(tab.cells)) {
      if (!changedByBot(cell, since)) continue;
      const at = parseCellAddress(address)!, past = order(at, from.at);
      if (step === 0 && (here ? past < 0 : past <= 0)) continue;
      if (!next || order(at, next) < 0) next = at;
    }
    if (next) return { tab: tab.id, at: next };
  }
  return null;
}
