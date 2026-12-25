import { useMemo, useState } from "react";

import { parseCellAddress, type SheetTab } from "../../../shared/sheet";
import { blockAt, headerRows, isTotals } from "./sheet-block";

/** The values a column hides, by column, and how many columns the tab had then: with more or fewer, a letter may name
 * another column, so the filter ends. */
interface Hidden { width: number; by: Record<number, ReadonlySet<string>> }
export interface FilterValue { text: string; count: number; shown: boolean }

/** Hides rows by the values of their columns, for this person and window only: the sheet itself does not change. Header
 * rows, a last row of totals, and the empty rows below always show. `textAt` is what a cell shows. */
export function useSheetFilter(tab: SheetTab, textAt: (at: { row: number; col: number }) => string, version: unknown) {
  const [hidden, setHidden] = useState<Record<string, Hidden>>({});
  const columnsOf = (one: SheetTab) => (hidden[one.id]?.width === one.columns ? hidden[one.id]!.by : undefined);
  const filters = (one: SheetTab) => Object.keys(columnsOf(one) ?? {}).length > 0;
  const columns = columnsOf(tab), active = filters(tab);
  const span = useMemo(() => {
    const rows = Object.entries(tab.cells).flatMap(([address, cell]) => (cell.v === "" ? [] : [parseCellAddress(address)!]));
    if (!rows.length) return { top: 0, bottom: -1 };
    let top = Infinity, bottom = 0, right = 0;
    for (const { row, col } of rows) { top = Math.min(top, row); bottom = Math.max(bottom, row); right = Math.max(right, col); }
    if (bottom > top && isTotals(tab, { top, bottom, left: 0, right }, bottom)) bottom--;
    const block = blockAt(tab, rows.find(({ row }) => row === top)!)!;
    return { top: Math.max(tab.frozen?.rows ?? 0, block.top + headerRows(tab, block)), bottom };
  }, [tab]);
  /** The rows that show, or null when all do. */
  const rows = useMemo((): number[] | null => {
    if (!active) return null;
    const list: number[] = [];
    for (let row = 0; row < tab.rows; row++) {
      if (row < span.top || row > span.bottom || Object.entries(columns!).every(([col, values]) => !values.has(textAt({ row, col: Number(col) })))) list.push(row);
    }
    return list;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, columns, tab, span, version]);

  const setColumn = (col: number, values: ReadonlySet<string>) => setHidden((was) => {
    const { [col]: _gone, ...rest } = columns ?? {};
    return { ...was, [tab.id]: { width: tab.columns, by: values.size ? { ...rest, [col]: values } : rest } };
  });
  return {
    rows,
    /** Whether a tab has a filter now. */
    filters,
    /** Rows of the data the filter looks at, and how many of them show. */
    total: Math.max(0, span.bottom - span.top + 1),
    showing: rows ? rows.filter((row) => row >= span.top && row <= span.bottom).length : 0,
    has: (col: number) => columns?.[col] !== undefined,
    /** What the column holds, each value once, in the order of the rows. */
    valuesOf(col: number): FilterValue[] {
      const counts = new Map<string, number>();
      for (let row = span.top; row <= span.bottom; row++) {
        const text = textAt({ row, col });
        counts.set(text, (counts.get(text) ?? 0) + 1);
      }
      return [...counts].map(([text, count]) => ({ text, count, shown: !columns?.[col]?.has(text) }));
    },
    show(col: number, texts: readonly string[], shown: boolean) {
      const next = new Set(columns?.[col]);
      for (const text of texts) { if (shown) next.delete(text); else next.add(text); }
      setColumn(col, next);
    },
    clear: () => setHidden((was) => ({ ...was, [tab.id]: { width: tab.columns, by: {} } })),
  };
}

export type SheetFilter = ReturnType<typeof useSheetFilter>;
