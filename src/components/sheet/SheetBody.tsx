import { useVirtualizer } from "@tanstack/react-virtual";
import { MoreHorizontal, Plus } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type PointerEvent } from "react";
import { flushSync } from "react-dom";

import { createEvaluator, isFormula, type CellValue } from "../../../shared/sheet-formula";
import { alignsRight, formatCellValue } from "../../../shared/sheet-format";
import { cellAddress, columnName, SHEET_LIMITS, type CellPosition, type SheetFormat, type SheetOp, type SheetState, type SheetStylePatch, type SheetTab } from "../../../shared/sheet";
import { cn } from "@/lib/cn";
import { activeLocale, t } from "@/lib/i18n";
import { InlineMenu, type InlineMenuItem } from "../document/InlineMenu";
import { alignClass, fillColor, fillText, FORMAT_CHOICES, sameFormat, withDecimals } from "./sheet-look";
import { boxRange, inBox, summarize } from "./sheet-summary";
import { SheetToolbar } from "./SheetToolbar";
import type { SheetEditor } from "./use-sheet-editor";

const ROW_H = 28;
const HEAD_H = 28;
const NUM_W = 48;
const COL_W = 104;
const MORE_ROWS = 100;

interface Selection { anchor: CellPosition; focus: CellPosition }
interface Editing { tab: string; at: CellPosition; text: string; base: number }

const bounds = (selection: Selection) => ({
  top: Math.min(selection.anchor.row, selection.focus.row), bottom: Math.max(selection.anchor.row, selection.focus.row),
  left: Math.min(selection.anchor.col, selection.focus.col), right: Math.max(selection.anchor.col, selection.focus.col),
});

/** Rows of text from a paste: tab-separated cells, one row a line, as spreadsheets copy them. */
export function pastedRows(text: string): string[][] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  return lines.map((line) => line.split("\t"));
}

/** The cells of one tab: a grid to move around with the keyboard, type into, paste into and change the shape of, the tools
 * and a formula bar above it, and the tabs and the sum of the selection below. With `since`, the cells a bot changed after
 * that change number are marked. */
export function SheetBody({ sheet, editor, canWrite, since, onSelection }: {
  sheet: SheetState; editor: SheetEditor; canWrite: boolean; since?: number;
  /** The selected cells, such as "B2:C9" ("B2:B2" for one), and the id of their tab. */
  onSelection?: (selection: { tab: string; range: string }) => void;
}) {
  const [tabId, setTabId] = useState(sheet.tabs[0]!.id);
  const tab = sheet.tabs.find((one) => one.id === tabId) ?? sheet.tabs[0]!;
  useEffect(() => { if (tab.id !== tabId) setTabId(tab.id); }, [tab.id, tabId]);
  const [selection, setSelection] = useState<Selection>({ anchor: { row: 0, col: 0 }, focus: { row: 0, col: 0 } });
  const [editing, setEditing] = useState<Editing | null>(null);
  useEffect(() => { if (editing && editing.tab !== tab.id) setEditing(null); }, [editing, tab.id]);
  const [widths, setWidths] = useState<Record<string, number>>({});
  const [renaming, setRenaming] = useState<{ id: string; name: string } | null>(null);
  const scroll = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLInputElement>(null);
  const dragging = useRef(false);
  useEffect(() => {
    const stop = () => { dragging.current = false; };
    window.addEventListener("pointerup", stop);
    return () => window.removeEventListener("pointerup", stop);
  }, []);
  const locale = activeLocale();

  const raw = (at: CellPosition): string => {
    const address = cellAddress(at);
    return editor.pendingValue(tab.id, address) ?? tab.cells[address]?.v ?? "";
  };
  const tabs = useMemo(() => sheet.tabs.map((one) => {
    const typed = Object.entries(one.cells).map(([address, cell]) => [address, editor.pendingValue(one.id, address) ?? cell.v] as const);
    return { ...one, cells: Object.fromEntries(typed.filter(([, v]) => v !== "").map(([address, v]) => [address, { ...one.cells[address]!, v }])) };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [sheet, editor.version]);
  const evaluator = useMemo(() => createEvaluator(tabs), [tabs]);
  const widthOf = (col: number) => widths[columnName(col)] ?? tab.widths?.[columnName(col)] ?? COL_W;
  const formatOf = (col: number): SheetFormat | undefined => tab.formats?.[columnName(col)];

  const rows = useVirtualizer({ count: tab.rows, getScrollElement: () => scroll.current, estimateSize: () => ROW_H, overscan: 8, paddingStart: HEAD_H });
  const cols = useVirtualizer({ horizontal: true, count: tab.columns, getScrollElement: () => scroll.current, estimateSize: widthOf, overscan: 3, paddingStart: NUM_W });
  useEffect(() => { cols.measure(); }, [tab.id, tab.widths, widths]); // eslint-disable-line react-hooks/exhaustive-deps

  const active = selection.focus;
  const box = bounds(selection);
  const range = boxRange(box);
  const report = useRef(onSelection);
  useEffect(() => { report.current = onSelection; });
  useEffect(() => { report.current?.({ tab: tab.id, range }); }, [tab.id, range]);
  const shown = (at: CellPosition): { text: string; value: CellValue } => {
    const typed = raw(at);
    const value = typed === "" ? null : evaluator.value(tab.id, cellAddress(at));
    const format = formatOf(at.col);
    if (!isFormula(typed) && format?.kind === "text") return { text: typed, value: typed };
    return { text: formatCellValue(value, format, locale), value };
  };

  const send = (ops: SheetOp[], base = sheet.seq) => { void editor.send(ops, { base }); };
  const focusGrid = () => scroll.current?.focus({ preventScroll: true });
  const reveal = (at: CellPosition) => { rows.scrollToIndex(at.row); cols.scrollToIndex(at.col); };
  const select = (at: CellPosition, extend = false) => {
    const clamped = { row: Math.max(0, Math.min(tab.rows - 1, at.row)), col: Math.max(0, Math.min(tab.columns - 1, at.col)) };
    setSelection((was) => (extend ? { anchor: was.anchor, focus: clamped } : { anchor: clamped, focus: clamped }));
    reveal(clamped);
  };
  const startEdit = (text?: string) => {
    if (!canWrite) return;
    // In the same key press, so the next letter already goes into the cell.
    flushSync(() => setEditing({ tab: tab.id, at: active, text: text ?? raw(active), base: sheet.seq }));
    input.current?.focus();
  };
  const commit = (move?: { row: number; col: number }) => {
    if (!editing) return;
    const { at, text, base } = editing;
    setEditing(null);
    if (editing.tab !== tab.id) return;
    if (text !== raw(at)) send([{ op: "set", tab: tab.id, at: cellAddress(at), values: [[text]] }], base);
    if (move) select({ row: at.row + move.row, col: at.col + move.col });
    focusGrid();
  };
  const cancel = () => { setEditing(null); focusGrid(); };
  const clearSelection = () => {
    if (!canWrite) return;
    send([{ op: "clear", tab: tab.id, range: boxRange(box) }]);
  };
  const setFormat = (format: SheetFormat | null) => {
    send([{ op: "format", tab: tab.id, columns: `${columnName(box.left)}:${columnName(box.right)}`, format }]);
    focusGrid();
  };
  const setDecimals = (by: 1 | -1) => {
    const ops: SheetOp[] = [];
    for (let col = box.left; col <= box.right; col++) {
      const format = withDecimals(formatOf(col), by);
      if (format) ops.push({ op: "format", tab: tab.id, columns: columnName(col), format });
    }
    if (ops.length) send(ops);
    focusGrid();
  };
  const setStyle = (style: SheetStylePatch) => {
    send([{ op: "style", tab: tab.id, range: boxRange(box), style }]);
    focusGrid();
  };
  const activeStyle = tab.styles?.[cellAddress(active)];
  const summary = useMemo(() => {
    const { top, bottom, left, right } = bounds(selection);
    if (top === bottom && left === right) return null;
    const found = summarize(tabs.find((one) => one.id === tab.id)!, { top, bottom, left, right }, (address) => evaluator.value(tab.id, address));
    return found.count > 1 ? found : null;
  }, [selection, tabs, tab.id, evaluator]);

  const onGridKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (editing || event.target !== scroll.current) return;
    if (canWrite && (event.metaKey || event.ctrlKey) && !event.altKey) {
      const key = event.key.toLowerCase();
      const act = key === "z" ? (event.shiftKey ? editor.redo : editor.undo) : key === "y" ? editor.redo : key === "b" ? () => setStyle({ bold: activeStyle?.bold !== true }) : null;
      if (act) { event.preventDefault(); act(); return; }
    }
    const step: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
    const move = step[event.key];
    if (move) {
      event.preventDefault();
      const far = event.metaKey || event.ctrlKey;
      select({ row: far && move[0] ? (move[0] < 0 ? 0 : tab.rows - 1) : active.row + move[0], col: far && move[1] ? (move[1] < 0 ? 0 : tab.columns - 1) : active.col + move[1] }, event.shiftKey);
      return;
    }
    if (event.key === "Tab") { event.preventDefault(); select({ row: active.row, col: active.col + (event.shiftKey ? -1 : 1) }); return; }
    if (event.key === "Enter" || event.key === "F2") { event.preventDefault(); startEdit(); return; }
    if (event.key === "Delete" || event.key === "Backspace") { event.preventDefault(); clearSelection(); return; }
    if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) { event.preventDefault(); startEdit(event.key); }
  };
  const onEditKey = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") { event.preventDefault(); commit({ row: event.shiftKey ? -1 : 1, col: 0 }); }
    else if (event.key === "Tab") { event.preventDefault(); commit({ row: 0, col: event.shiftKey ? -1 : 1 }); }
    else if (event.key === "Escape") { event.preventDefault(); cancel(); }
  };
  const onCopy = (event: ClipboardEvent<HTMLDivElement>) => {
    if (editing) return;
    event.preventDefault();
    const lines: string[] = [];
    for (let row = box.top; row <= box.bottom; row++) {
      const cells: string[] = [];
      for (let col = box.left; col <= box.right; col++) cells.push(shown({ row, col }).text.replace(/[\t\n]/g, " "));
      lines.push(cells.join("\t"));
    }
    event.clipboardData.setData("text/plain", lines.join("\n"));
  };
  const onPaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (editing || !canWrite) return;
    event.preventDefault();
    const values = pastedRows(event.clipboardData.getData("text/plain"));
    const width = Math.max(...values.map((row) => row.length));
    if (box.top + values.length > SHEET_LIMITS.rows || box.left + width > SHEET_LIMITS.columns) return;
    send([{ op: "set", tab: tab.id, at: cellAddress({ row: box.top, col: box.left }), values }]);
    setSelection({ anchor: { row: box.top, col: box.left }, focus: { row: box.top + values.length - 1, col: box.left + width - 1 } });
  };

  const resizeFrom = (col: number) => (event: PointerEvent<HTMLDivElement>) => {
    if (!canWrite) return;
    event.preventDefault();
    event.stopPropagation();
    const startX = event.clientX, start = widthOf(col), letter = columnName(col);
    const clamp = (x: number) => Math.round(Math.min(SHEET_LIMITS.width.max, Math.max(SHEET_LIMITS.width.min, start + (x - startX))));
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    const move = (next: globalThis.PointerEvent) => setWidths((was) => ({ ...was, [letter]: clamp(next.clientX) }));
    const up = (next: globalThis.PointerEvent) => {
      target.removeEventListener("pointermove", move);
      target.removeEventListener("pointerup", up);
      const width = clamp(next.clientX);
      if (width !== start) send([{ op: "width", tab: tab.id, column: letter, width }]);
      setTimeout(() => setWidths((was) => { const { [letter]: _gone, ...rest } = was; return rest; }), 1500);
    };
    target.addEventListener("pointermove", move);
    target.addEventListener("pointerup", up);
  };

  const formatItems = (col: number): InlineMenuItem[] => {
    const current = formatOf(col);
    const set = (format: SheetFormat | null) => send([{ op: "format", tab: tab.id, columns: columnName(col), format }]);
    return FORMAT_CHOICES.map(({ key, format }) => ({ key, label: t(key), checked: sameFormat(current, format), onSelect: () => set(format) }));
  };
  const columnMenu = (col: number): InlineMenuItem[] => [
    { key: "left", label: t("sheet.column.insertLeft"), disabled: tab.columns >= SHEET_LIMITS.columns, onSelect: () => send([{ op: "insert_columns", tab: tab.id, at: columnName(col) }]) },
    { key: "right", label: t("sheet.column.insertRight"), disabled: tab.columns >= SHEET_LIMITS.columns, onSelect: () => send([{ op: "insert_columns", tab: tab.id, at: columnName(col + 1) }]) },
    { key: "format", label: t("sheet.column.format"), submenu: formatItems(col) },
    { key: "delete", label: t("sheet.column.delete"), danger: true, separatorBefore: true, disabled: tab.columns <= 1, onSelect: () => send([{ op: "delete_columns", tab: tab.id, at: columnName(col) }]) },
  ];
  const rowMenu = (row: number): InlineMenuItem[] => [
    { key: "above", label: t("sheet.row.insertAbove"), disabled: tab.rows >= SHEET_LIMITS.rows, onSelect: () => send([{ op: "insert_rows", tab: tab.id, at: row + 1 }]) },
    { key: "below", label: t("sheet.row.insertBelow"), disabled: tab.rows >= SHEET_LIMITS.rows, onSelect: () => send([{ op: "insert_rows", tab: tab.id, at: row + 2 }]) },
    { key: "delete", label: t("sheet.row.delete"), danger: true, separatorBefore: true, disabled: tab.rows <= 1, onSelect: () => send([{ op: "delete_rows", tab: tab.id, at: row + 1 }]) },
  ];
  const tabMenu = (one: SheetTab): InlineMenuItem[] => [
    { key: "rename", label: t("sheet.tab.rename"), onSelect: () => setRenaming({ id: one.id, name: one.name }) },
    { key: "delete", label: t("sheet.tab.delete"), danger: true, disabled: sheet.tabs.length <= 1, onSelect: () => send([{ op: "delete_tab", tab: one.id }]) },
  ];
  const finishRename = () => {
    if (!renaming) return;
    const name = renaming.name.trim();
    const was = sheet.tabs.find((one) => one.id === renaming.id);
    setRenaming(null);
    if (name && was && name !== was.name) send([{ op: "rename_tab", tab: renaming.id, name }]);
  };

  const scrollTop = rows.scrollOffset ?? 0, scrollLeft = cols.scrollOffset ?? 0;
  const left = (col: number) => cols.getVirtualItems().find((item) => item.index === col)?.start ?? NUM_W + Array.from({ length: col }, (_, i) => widthOf(i)).reduce((a, b) => a + b, 0);
  // A sum of dates is no date.
  const sumFormat = formatOf(active.col)?.kind === "date" ? undefined : formatOf(active.col);
  const activeText = editing ? editing.text : raw(active);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {canWrite && (
        // An open edit is saved before a tool runs, or it would be saved over what the tool did.
        <div onClickCapture={() => commit()}><SheetToolbar format={formatOf(active.col)} style={activeStyle} align={activeStyle?.align ?? (alignsRight(shown(active).value) ? "right" : "left")}
          history={editor} onFormat={setFormat} onDecimals={setDecimals} onStyle={setStyle} /></div>
      )}
      <div className="flex items-center gap-2 border-b border-hairline/40 px-3 py-1.5">
        <span data-sheet-address className="w-14 shrink-0 rounded bg-ink/[0.04] px-2 py-0.5 text-center font-mono text-[12px] text-ink-secondary">{cellAddress(active)}</span>
        <span aria-hidden className="text-[13px] italic text-ink-tertiary">fx</span>
        <input data-sheet-formula value={activeText} readOnly={!canWrite} aria-label={t("sheet.formulaBar")} dir="auto"
          onChange={(event) => setEditing((was) => (was ? { ...was, text: event.target.value } : { tab: tab.id, at: active, text: event.target.value, base: sheet.seq }))}
          onKeyDown={onEditKey}
          className="min-w-0 flex-1 rounded bg-transparent px-1 py-0.5 font-mono text-[13px] text-ink outline-none focus:bg-ink/[0.04]" />
      </div>
      <div ref={scroll} role="grid" aria-label={t("sheet.gridLabel", { tab: tab.name })} aria-rowcount={tab.rows} aria-colcount={tab.columns} tabIndex={0}
        aria-activedescendant={`sheet-cell-${cellAddress(active)}`} data-sheet-grid
        onKeyDown={onGridKey} onCopy={onCopy} onPaste={onPaste}
        className="relative min-h-0 flex-1 overflow-auto outline-none">
        <div style={{ height: rows.getTotalSize(), width: cols.getTotalSize() }} className="relative">
          {rows.getVirtualItems().map((row) => cols.getVirtualItems().map((col) => {
            const at = { row: row.index, col: col.index };
            const { text, value } = shown(at);
            const inside = inBox(box, at), style = tab.styles?.[cellAddress(at)], cell = tab.cells[cellAddress(at)];
            const marked = since !== undefined && cell !== undefined && cell.seq > since && cell.by.kind === "bot";
            const isActive = row.index === active.row && col.index === active.col;
            return (
              <div key={`${row.index}:${col.index}`} id={`sheet-cell-${cellAddress(at)}`} role="gridcell" aria-selected={inside}
                data-cell={cellAddress(at)} data-changed={marked || undefined}
                onPointerDown={(event) => { if (event.button !== 0) return; if (editing) commit(); select(at, event.shiftKey); focusGrid(); dragging.current = event.pointerType === "mouse"; }}
                onPointerEnter={() => { if (dragging.current) select(at, true); }}
                onDoubleClick={() => startEdit()}
                style={{ top: row.start, left: col.start, width: col.size, height: row.size, backgroundColor: fillColor(style?.fill), color: fillText(style?.fill) }}
                className={cn("absolute select-none truncate border-b border-e border-hairline/30 px-1.5 text-[13px] leading-[27px] text-ink",
                  alignClass(style?.align, alignsRight(value)), alignsRight(value) && "tabular-nums", style?.bold && "font-semibold",
                  marked && !isActive && "shadow-[inset_0_0_0_2px_var(--color-success)]",
                  inside && !isActive && "bg-[linear-gradient(color-mix(in_srgb,var(--color-accent)_12%,transparent),color-mix(in_srgb,var(--color-accent)_12%,transparent))]", isActive && "z-[1] outline outline-2 -outline-offset-1 outline-accent")}>
                {text}
              </div>
            );
          }))}
          {editing && (
            <input ref={input} value={editing.text} dir="auto" aria-label={t("sheet.editCell", { cell: cellAddress(editing.at) })}
              onChange={(event) => setEditing({ ...editing, text: event.target.value })} onKeyDown={onEditKey} onBlur={() => commit()}
              style={{ top: (rows.getVirtualItems().find((item) => item.index === editing.at.row)?.start ?? HEAD_H + editing.at.row * ROW_H), left: left(editing.at.col), width: Math.max(widthOf(editing.at.col), 160), height: ROW_H }}
              className="absolute z-[3] bg-panel px-1.5 text-[13px] text-ink shadow-md outline outline-2 -outline-offset-1 outline-accent" />
          )}
          <div className="absolute start-0 z-[4] flex" style={{ top: scrollTop, height: HEAD_H, width: cols.getTotalSize() }}>
            <div className="absolute start-0 top-0 z-[1] border-b border-e border-hairline/40 bg-raised" style={{ left: scrollLeft, width: NUM_W, height: HEAD_H }} />
            {cols.getVirtualItems().map((col) => (
              <div key={col.index} role="columnheader" data-column={columnName(col.index)} style={{ left: col.start, width: col.size, height: HEAD_H }}
                className={cn("absolute top-0 flex select-none items-center justify-center border-b border-e border-hairline/40 bg-raised text-[12px] font-medium text-ink-secondary",
                  col.index >= box.left && col.index <= box.right && "bg-accent/15 text-ink")}
                onPointerDown={(event) => { if ((event.target as HTMLElement).closest("button,[data-resize]")) return; setSelection({ anchor: { row: 0, col: col.index }, focus: { row: tab.rows - 1, col: col.index } }); focusGrid(); }}>
                {columnName(col.index)}
                {canWrite && col.index === active.col && (
                  <div className="absolute end-1 top-0.5">
                    <InlineMenu items={columnMenu(col.index)} label={t("sheet.column.menu", { column: columnName(col.index) })} align="end"
                      trigger={<span className="ui-icon-button h-6 w-6"><MoreHorizontal size={14} aria-hidden /></span>} />
                  </div>
                )}
                {canWrite && <div data-resize aria-hidden onPointerDown={resizeFrom(col.index)} className="absolute -end-1 top-0 z-[1] h-full w-2 cursor-col-resize" />}
              </div>
            ))}
          </div>
          {rows.getVirtualItems().map((row) => (
            <div key={row.index} role="rowheader" data-row={row.index + 1} style={{ top: row.start, left: scrollLeft, width: NUM_W, height: row.size }}
              className={cn("absolute z-[2] flex select-none items-center justify-center border-b border-e border-hairline/40 bg-raised text-[12px] text-ink-secondary",
                row.index >= box.top && row.index <= box.bottom && "bg-accent/15 text-ink", canWrite && row.index === active.row && "justify-start ps-1.5")}
              onPointerDown={(event) => { if ((event.target as HTMLElement).closest("button")) return; setSelection({ anchor: { row: row.index, col: 0 }, focus: { row: row.index, col: tab.columns - 1 } }); focusGrid(); }}>
              {row.index + 1}
              {canWrite && row.index === active.row && (
                <div className="absolute end-0 top-0.5">
                  <InlineMenu items={rowMenu(row.index)} label={t("sheet.row.menu", { row: row.index + 1 })}
                    trigger={<span className="ui-icon-button h-6 w-5"><MoreHorizontal size={12} aria-hidden /></span>} />
                </div>
              )}
            </div>
          ))}
        </div>
        {canWrite && tab.rows < SHEET_LIMITS.rows && (
          <div className="sticky start-0 px-3 py-2">
            <button type="button" className="ui-button ui-button-sm" onClick={() => send([{ op: "insert_rows", tab: tab.id, at: tab.rows + 1, count: Math.min(MORE_ROWS, SHEET_LIMITS.rows - tab.rows) }])}>
              <Plus size={14} aria-hidden />{t("sheet.moreRows", { count: Math.min(MORE_ROWS, SHEET_LIMITS.rows - tab.rows) })}
            </button>
          </div>
        )}
      </div>
      <div className="flex items-center border-t border-hairline/40">
      <div role="tablist" aria-label={t("sheet.tabs")} className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto px-2 py-1.5">
        {sheet.tabs.map((one) => renaming?.id === one.id ? (
          <input key={one.id} autoFocus value={renaming.name} maxLength={SHEET_LIMITS.tabName} aria-label={t("sheet.tab.rename")}
            onChange={(event) => setRenaming({ id: one.id, name: event.target.value })} onBlur={finishRename}
            onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); if (event.key === "Escape") setRenaming(null); }}
            className="w-32 rounded-md bg-ink/[0.06] px-2 py-1 text-[13px] text-ink outline-none" />
        ) : (
          <div key={one.id} className="flex items-center">
            <button type="button" role="tab" aria-selected={one.id === tab.id} data-sheet-tab={one.id}
              onClick={() => { setTabId(one.id); setSelection({ anchor: { row: 0, col: 0 }, focus: { row: 0, col: 0 } }); setEditing(null); }}
              onDoubleClick={() => { if (canWrite) setRenaming({ id: one.id, name: one.name }); }}
              className={cn("max-w-[160px] truncate rounded-md px-2.5 py-1 text-[13px]", one.id === tab.id ? "bg-ink/[0.08] font-medium text-ink" : "text-ink-secondary hover:bg-ink/[0.04]")}>
              <bdi dir="auto">{one.name}</bdi>
            </button>
            {canWrite && one.id === tab.id && (
              <InlineMenu items={tabMenu(one)} label={t("sheet.tab.menu", { tab: one.name })}
                trigger={<span className="ui-icon-button h-6 w-6"><MoreHorizontal size={14} aria-hidden /></span>} />
            )}
          </div>
        ))}
        {canWrite && sheet.tabs.length < SHEET_LIMITS.tabs && (
          <button type="button" aria-label={t("sheet.tab.add")} title={t("sheet.tab.add")} className="ui-icon-button" onClick={() => send([{ op: "add_tab" }])}>
            <Plus size={16} aria-hidden />
          </button>
        )}
      </div>
      {summary && (
        <div data-sheet-summary className="flex shrink-0 items-center gap-3 px-3 text-[12px] leading-4 tabular-nums text-ink-secondary">
          {summary.numbers > 0 && <span>{t("sheet.summary.sum", { value: formatCellValue(summary.sum, sumFormat, locale) })}</span>}
          {summary.numbers > 0 && <span>{t("sheet.summary.average", { value: formatCellValue(summary.sum / summary.numbers, sumFormat, locale) })}</span>}
          <span>{t("sheet.summary.count", { value: String(summary.count) })}</span>
        </div>
      )}
      </div>
    </div>
  );
}
