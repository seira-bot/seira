import { createEvaluator, FormulaError, isFormula, moveRowIn, type CellValue } from "../../shared/sheet-formula.ts";
import { cellAddress, SHEET_LIMITS as L, type SheetAuthor, type SheetTab } from "../../shared/sheet.ts";

const collator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });
const kindOf = (value: CellValue) => (typeof value === "number" ? 0 : typeof value === "string" ? 1 : typeof value === "boolean" ? 2 : 3);

/** Numbers, then texts, true and false, and errors. */
function compare(a: CellValue, b: CellValue): number {
  const kind = kindOf(a) - kindOf(b);
  if (kind) return kind;
  if (typeof a === "string") return collator.compare(a, b as string);
  return a instanceof FormulaError || a === null ? 0 : Number(a) - Number(b);
}

export interface SortBox { top: number; bottom: number; left: number; right: number; by: number; descending: boolean }

/** The rows of `box`, in the order they go in: by the value that column `by` shows, empty ones last, equal ones as they were.
 * Spends from `budget`, the formula steps left for the write; null when they run out, since the order would be wrong. */
export function sortedRows(tabs: readonly SheetTab[], tab: SheetTab, box: SortBox, budget: { steps: number }): number[] | null {
  const { value, used } = createEvaluator(tabs, { steps: budget.steps });
  const rows = Array.from({ length: box.bottom - box.top + 1 }, (_, i) => {
    const row = box.top + i, shown = value(tab.id, cellAddress({ row, col: box.by }));
    return { row, value: shown === "" ? null : shown };
  });
  const { steps, spent } = used();
  if (spent) return null;
  budget.steps -= steps;
  const turn = box.descending ? -1 : 1;
  rows.sort((a, b) => (a.value === null || b.value === null ? Number(a.value === null) - Number(b.value === null) : turn * compare(a.value, b.value)) || a.row - b.row);
  return rows.map(({ row }) => row);
}

/** Moves cells and looks so that `order[i]` becomes row `box.top + i`. Answers how many cells changed,
 * or the address of a formula that would grow too long, with nothing moved. */
export function moveRows(tab: SheetTab, box: SortBox, order: readonly number[], write: { seq: number; author: SheetAuthor }): number | string {
  const cells: Array<[string, string]> = [], styles: Array<[string, NonNullable<SheetTab["styles"]>[string] | undefined]> = [];
  for (const [i, from] of order.entries()) {
    const to = box.top + i;
    if (from === to) continue;
    for (let col = box.left; col <= box.right; col++) {
      const was = cellAddress({ row: from, col }), now = cellAddress({ row: to, col });
      const raw = tab.cells[was]?.v ?? "", v = isFormula(raw) ? moveRowIn(raw, { here: tab.name, from, to }) : raw;
      if (v.length > L.cell) return was;
      if (v !== (tab.cells[now]?.v ?? "")) cells.push([now, v]);
      if (tab.styles?.[was] !== tab.styles?.[now]) styles.push([now, tab.styles![was]]);
    }
  }
  for (const [address, v] of cells) tab.cells[address] = { v, seq: write.seq, by: write.author };
  for (const [address, style] of styles) {
    if (style) tab.styles![address] = { ...style };
    else delete tab.styles![address];
  }
  if (cells.length || styles.length) tab.moved = write.seq;
  return cells.length;
}
