import { ArrowDown, ArrowLeft, ArrowRight, ArrowUp, CopyPlus, MoreHorizontal, MoreVertical, Plus, Trash2 } from "lucide-react";
import type { Command, Transaction } from "prosemirror-state";
import type { EditorView } from "prosemirror-view";
import { useLayoutEffect, useRef, useState } from "react";

import { DOCUMENT_LIMITS } from "../../../shared/document";
import { t } from "@/lib/i18n";
import { cn } from "@/lib/cn";
import { InlineMenu, type InlineMenuItem } from "./InlineMenu";
import { deleteBlock } from "./document-commands";
import { addColumn, addRow, deleteColumn, deleteRow, type Cell } from "./document-tables";

const EDGE = "absolute flex items-center justify-center rounded-md border border-hairline/40 bg-raised text-ink-secondary hover:bg-raised-hover hover:text-ink";
const PILL = "flex items-center justify-center rounded-md border border-hairline/60 bg-panel text-ink-secondary shadow-sm hover:text-ink";

/** The buttons on the edges of the table the caret is in: its row, its column, and one more of each. */
export function DocumentTableTools({ view, cell, run }: { view: EditorView; cell: Cell; run(command: Command): void }) {
  const [box, setBox] = useState<Record<"left" | "top" | "width" | "height" | "column" | "row" | "rowHeight", number> | null>(null);
  const layer = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const measure = () => {
      const table = view.nodeDOM(cell.pos), one = view.nodeDOM(cell.at(cell.row, cell.column)), page = layer.current?.offsetParent;
      if (!(table instanceof HTMLElement) || !(one instanceof HTMLElement) || !page) return;
      const zero = page.getBoundingClientRect(), all = table.getBoundingClientRect(), here = one.getBoundingClientRect();
      const next = {
        left: all.left - zero.left, top: all.top - zero.top, width: all.width, height: all.height,
        column: Math.max(16, Math.min(here.left + here.width / 2 - all.left, all.width - 16)), row: here.top - all.top, rowHeight: here.height,
      };
      setBox((was) => (was && Object.entries(next).every(([key, value]) => Math.abs(was[key as keyof typeof next] - value) < 0.5) ? was : next));
    };
    measure();
    const table = view.nodeDOM(cell.pos);
    if (!(table instanceof HTMLElement)) return;
    const watch = new ResizeObserver(measure);
    watch.observe(table);
    table.addEventListener("scroll", measure);
    return () => { watch.disconnect(); table.removeEventListener("scroll", measure); };
  });
  const change = (make: (tr: Transaction) => Transaction): Command => (state, dispatch) => { dispatch?.(make(state.tr).scrollIntoView()); return true; };
  const full = { rows: cell.rows >= DOCUMENT_LIMITS.tableRows, columns: cell.columns >= DOCUMENT_LIMITS.tableColumns };
  const { row, column } = cell;
  const removeTable: InlineMenuItem = { key: "table", label: t("document.table.delete"), icon: <Trash2 size={16} />, danger: true, onSelect: () => run(deleteBlock(cell.pos)) };
  const columnItems: InlineMenuItem[] = [
    { key: "left", label: t("document.table.columnLeft"), icon: <ArrowLeft size={16} className="rtl:rotate-180" />, disabled: full.columns, onSelect: () => run(change((tr) => addColumn(tr, cell, column))) },
    { key: "right", label: t("document.table.columnRight"), icon: <ArrowRight size={16} className="rtl:rotate-180" />, disabled: full.columns, onSelect: () => run(change((tr) => addColumn(tr, cell, column + 1))) },
    { key: "copy", label: t("document.table.copyColumn"), icon: <CopyPlus size={16} />, disabled: full.columns, onSelect: () => run(change((tr) => addColumn(tr, cell, column + 1, column))) },
    { key: "delete", label: t("document.table.deleteColumn"), icon: <Trash2 size={16} />, danger: true, separatorBefore: true, onSelect: () => run(change((tr) => deleteColumn(tr, cell))) },
    removeTable,
  ];
  const rowItems: InlineMenuItem[] = [
    { key: "above", label: t("document.table.rowAbove"), icon: <ArrowUp size={16} />, disabled: full.rows, onSelect: () => run(change((tr) => addRow(tr, cell, row))) },
    { key: "below", label: t("document.table.rowBelow"), icon: <ArrowDown size={16} />, disabled: full.rows, onSelect: () => run(change((tr) => addRow(tr, cell, row + 1))) },
    { key: "copy", label: t("document.table.copyRow"), icon: <CopyPlus size={16} />, disabled: full.rows, onSelect: () => run(change((tr) => addRow(tr, cell, row + 1, row))) },
    { key: "delete", label: t("document.table.deleteRow"), icon: <Trash2 size={16} />, danger: true, separatorBefore: true, onSelect: () => run(change((tr) => deleteRow(tr, cell))) },
    removeTable,
  ];
  return (
    <div ref={layer} data-document-table-tools className="pointer-events-none absolute z-10 [&_button]:pointer-events-auto [&_[role=menu]]:pointer-events-auto"
      style={box ? { left: box.left, top: box.top, width: box.width, height: box.height } : { visibility: "hidden" }}>
      {box && <>
        <button type="button" aria-label={t("document.table.addColumn")} title={t("document.table.addColumn")} disabled={full.columns} onMouseDown={(event) => event.preventDefault()}
          onClick={() => run(change((tr) => addColumn(tr, cell, cell.columns)))} className={cn(EDGE, "inset-y-0 -end-[18px] w-4")}><Plus size={14} aria-hidden /></button>
        <button type="button" aria-label={t("document.table.addRow")} title={t("document.table.addRow")} disabled={full.rows} onMouseDown={(event) => event.preventDefault()}
          onClick={() => run(change((tr) => addRow(tr, cell, cell.rows)))} className={cn(EDGE, "inset-x-0 -bottom-[18px] h-4")}><Plus size={14} aria-hidden /></button>
        <div className="absolute z-10 -translate-x-1/2 focus-within:z-20" style={{ left: box.column, top: -9 }}>
          <InlineMenu label={t("document.table.columnOptions")} items={columnItems} trigger={<span className={cn(PILL, "h-[18px] w-7")}><MoreHorizontal size={14} aria-hidden /></span>} />
        </div>
        <div className="absolute start-0 z-10 -translate-x-1/2 focus-within:z-20 rtl:translate-x-1/2" style={{ top: box.row + box.rowHeight / 2 - 14 }}>
          <InlineMenu label={t("document.table.rowOptions")} items={rowItems} trigger={<span className={cn(PILL, "h-7 w-3.5")}><MoreVertical size={14} aria-hidden /></span>} />
        </div>
      </>}
    </div>
  );
}
