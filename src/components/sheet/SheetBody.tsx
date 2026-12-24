import { defaultRangeExtractor, useVirtualizer, type Range } from "@tanstack/react-virtual";
import { ListFilter, MoreHorizontal, Plus } from "lucide-react";
import { useCallback, useDeferredValue, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type ClipboardEvent, type KeyboardEvent, type PointerEvent, type Ref } from "react";
import { flushSync } from "react-dom";

import { createEvaluator, FormulaError, formulaParses, isFormula, type CellValue } from "../../../shared/sheet-formula";
import { alignsRight, formatCellValue } from "../../../shared/sheet-format";
import { cellAddress, columnName, parseCellAddress, SHEET_LIMITS, type CellPosition, type SheetFormat, type SheetOp, type SheetState, type SheetStyle, type SheetStylePatch, type SheetTab } from "../../../shared/sheet";
import { cn } from "@/lib/cn";
import { activeLocale, t } from "@/lib/i18n";
import { InlineMenu, type InlineMenuItem } from "../document/InlineMenu";
import { closed, hintAt, numbersBeside, usedBoxes, type FunctionName } from "./formula-hint";
import { sortBox } from "./sheet-block";
import { changedByBot, nextChange, type SheetPlace } from "./sheet-changes";
import { alignClass, fillColor, fillText, FORMAT_CHOICES, sameFormat, withDecimals } from "./sheet-look";
import { boxRange, inBox, summarize } from "./sheet-summary";
import { SheetFilterMenu } from "./SheetFilterMenu";
import { CellErrorCard, FormulaHintCard } from "./SheetHints";
import { SheetStart } from "./SheetStart";
import { SheetToolbar } from "./SheetToolbar";
import type { SheetEditor } from "./use-sheet-editor";
import { useSheetFilter } from "./use-sheet-filter";

const ROW_H = 28;
const HEAD_H = 28;
const NUM_W = 48;
const COL_W = 104;
const MORE_ROWS = 100;
/** A sheet that nobody changed yet starts with a question, for someone who may fill it. */
export function SheetBody(props: Parameters<typeof SheetGrid>[0]) {
  const [begun, setBegun] = useState(false);
  if (!begun && props.canWrite && props.sheet.seq === 0) return <SheetStart sheet={props.sheet} editor={props.editor} onDone={() => setBegun(true)} />;
  return <SheetGrid {...props} />;
}

/** Room a hint needs below its cell; with less, it goes above. */
const HINT_H = 200, HINT_W = 288;
/** Cells looked through for where an error comes from. */
const SOURCE_CELLS = 2_000;
const NOW_STEPS = 200_000;
const ERROR_TINT = "color-mix(in srgb, var(--color-danger) 14%, transparent)";
const SELECTED_TINT = "color-mix(in srgb, var(--color-accent) 12%, transparent)";
/** The rows or columns to draw: those in view, and the first ones that stay there. */
const withHeld = (held: number) => (range: Range) => {
  const seen = defaultRangeExtractor(range);
  return [...Array.from({ length: Math.min(held, range.count) }, (_, i) => i).filter((i) => i < (seen[0] ?? 0)), ...seen];
};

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

export interface SheetHandle {
  /** Selects the next (1) or the previous (-1) cell that a bot changed after `since`, in any tab, and brings it into view. */
  stepChange(direction: 1 | -1): void;
}

/** The cells of one tab: a grid to move around with the keyboard, type into, paste into and change the shape of, the tools
 * and a formula bar above it, and the tabs and the sum of the selection below. With `since`, the cells a bot changed after
 * that change number are marked. */
function SheetGrid({ sheet, editor, canWrite, since, onSelection, onAsk, ref }: {
  sheet: SheetState; editor: SheetEditor; canWrite: boolean; since?: number;
  /** The selected cells, such as "B2:C9" ("B2:B2" for one), and the id of their tab. */
  onSelection?: (selection: { tab: string; range: string }) => void;
  /** Asks the bot about a cell with an error. */
  onAsk?: (text: string) => void;
  ref?: Ref<SheetHandle>;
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
  const bar = useRef<HTMLInputElement>(null);
  const [caret, setCaret] = useState(0);
  const [choice, setChoice] = useState(0);
  /** The reference last picked with the pointer: the next pick takes its place. */
  const [picked, setPicked] = useState<{ start: number; end: number } | null>(null);
  const pointing = useRef<CellPosition | null>(null);
  const nextCaret = useRef<number | null>(null);
  useLayoutEffect(() => {
    if (nextCaret.current === null) return;
    const field = document.activeElement === bar.current ? bar.current : input.current;
    field?.focus();
    field?.setSelectionRange(nextCaret.current, nextCaret.current);
    nextCaret.current = null;
  });
  useEffect(() => {
    const stop = () => { dragging.current = false; pointing.current = null; };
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

  const shown = (at: CellPosition): { text: string; value: CellValue } => {
    const typed = raw(at);
    const value = typed === "" ? null : evaluator.value(tab.id, cellAddress(at));
    const format = formatOf(at.col);
    if (!isFormula(typed) && format?.kind === "text") return { text: typed, value: typed };
    // A typed date counts as a number; with no format chosen it still shows as the date.
    if (!format && typeof value === "number" && /^\d{4}-\d{2}-\d{2}$/.test(typed)) return { text: typed, value };
    return { text: formatCellValue(value, format, locale), value };
  };
  const filter = useSheetFilter(tab, (at) => shown(at).text, evaluator);
  const [hiddenError, setHiddenError] = useState<string | null>(null);
  const [filtering, setFiltering] = useState(false);
  const visible = filter.rows;
  const rowAt = (index: number) => visible?.[index] ?? index;
  /** The place of a row among those that show; of a hidden one, the place of the next that does. */
  const indexOf = (row: number): number => {
    if (!visible) return row;
    const found = visible.findIndex((one) => one >= row);
    return found < 0 ? visible.length - 1 : found;
  };
  const heldRows = tab.frozen?.rows ?? 0, heldColumns = tab.frozen?.columns ?? 0;
  const heldWidth = Array.from({ length: heldColumns }, (_, col) => widthOf(col)).reduce((a, b) => a + b, 0);

  const rows = useVirtualizer({ count: visible?.length ?? tab.rows, getScrollElement: () => scroll.current, estimateSize: () => ROW_H, overscan: 8, paddingStart: HEAD_H,
    scrollPaddingStart: HEAD_H + heldRows * ROW_H, rangeExtractor: useCallback(withHeld(heldRows), [heldRows]) }); // eslint-disable-line react-hooks/exhaustive-deps
  const cols = useVirtualizer({ horizontal: true, count: tab.columns, getScrollElement: () => scroll.current, estimateSize: widthOf, overscan: 3, paddingStart: NUM_W,
    scrollPaddingStart: NUM_W + heldWidth, rangeExtractor: useCallback(withHeld(heldColumns), [heldColumns]) }); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { cols.measure(); }, [tab.id, tab.widths, widths]); // eslint-disable-line react-hooks/exhaustive-deps

  const active = selection.focus;
  const box = bounds(selection);
  const hideError = hiddenError === cellAddress(active);
  useEffect(() => setHiddenError(null), [tab.id, active.row, active.col]);
  const hides = useMemo(() => {
    const showing = visible && new Set(visible);
    return (row: number) => Boolean(showing && !showing.has(row));
  }, [visible]);
  const range = boxRange(box);
  const report = useRef(onSelection);
  useEffect(() => { report.current = onSelection; });
  useEffect(() => { report.current?.({ tab: tab.id, range }); }, [tab.id, range]);
  const send = (ops: SheetOp[], base = sheet.seq) => { void editor.send(ops, { base }); };
  const focusGrid = () => scroll.current?.focus({ preventScroll: true });
  const reveal = (at: CellPosition) => { rows.scrollToIndex(indexOf(at.row)); cols.scrollToIndex(at.col); };
  const select = (at: CellPosition, extend = false) => {
    const clamped = { row: Math.max(0, Math.min(tab.rows - 1, at.row)), col: Math.max(0, Math.min(tab.columns - 1, at.col)) };
    setSelection((was) => (extend ? { anchor: was.anchor, focus: clamped } : { anchor: clamped, focus: clamped }));
    reveal(clamped);
  };
  /** The row `step` rows away among those that show. */
  const rowBy = (row: number, step: number) => (step === 0 || !visible ? row + step : rowAt(Math.max(0, Math.min(visible.length - 1, indexOf(row) + step))));
  /** The rows of the selection that show: a filter keeps changes and copies off the rows it hides. */
  const selectedRows = () => Array.from({ length: box.bottom - box.top + 1 }, (_, i) => box.top + i).filter((row) => !hides(row));
  const startEdit = (text?: string) => {
    if (!canWrite) return;
    // In the same key press, so the next letter already goes into the cell.
    flushSync(() => setEditing({ tab: tab.id, at: active, text: text ?? raw(active), base: sheet.seq }));
    input.current?.focus();
    setCaret((text ?? raw(active)).length);
    setChoice(0);
    setPicked(null);
  };
  const typed = (field: HTMLInputElement) => {
    const text = field.value;
    setEditing((was) => (was ? { ...was, text } : { tab: tab.id, at: active, text, base: sheet.seq }));
    setCaret(field.selectionStart ?? text.length);
    setChoice(0);
    setPicked(null);
  };
  const moved = (field: HTMLInputElement) => {
    const at = field.selectionStart ?? 0;
    setCaret(at);
    if (picked && at !== picked.end) setPicked(null);
  };
  const hint = editing ? hintAt(editing.text, caret) : null;
  const put = (text: string, start: number, end: number, by: string, at = start + by.length) => {
    setEditing((was) => was && { ...was, text: text.slice(0, start) + by + text.slice(end) });
    setCaret(at);
    setChoice(0);
    nextCaret.current = at;
  };
  const pickFunction = (name: FunctionName) => {
    if (!editing || !hint) return;
    setPicked(null);
    put(editing.text, hint.from, caret, name === "TODAY" ? "TODAY()" : editing.text[caret] === "(" ? name : `${name}(`);
  };
  /** Puts the cells from `from` to `to` in the formula at the caret. */
  const pickCells = (from: CellPosition, to: CellPosition) => {
    if (!editing) return;
    const box = bounds({ anchor: from, focus: to }), ref = box.top === box.bottom && box.left === box.right ? cellAddress(from) : boxRange(box);
    const start = picked?.start ?? caret;
    setPicked({ start, end: start + ref.length });
    put(editing.text, start, picked?.end ?? caret, ref);
  };
  const startFunction = (name: FunctionName) => {
    const range = numbersBeside(tab, active) ?? "", text = `=${name}(${range}`;
    startEdit(text);
    if (range) setPicked({ start: text.length - range.length, end: text.length });
  };
  // After the letter shows, and with few steps, so that typing stays quick in a sheet with many formulas.
  const settled = useDeferredValue(editing);
  const nowShows = useMemo(() => {
    if (!settled || settled.tab !== tab.id || !isFormula(settled.text)) return null;
    const text = closed(settled.text), address = cellAddress(settled.at);
    if (!formulaParses(text)) return null;
    const { value, used } = createEvaluator(tabs.map((one) => (one.id === tab.id ? { ...one, cells: { ...one.cells, [address]: { v: text, seq: 0, by: one.by } } } : one)), { steps: NOW_STEPS });
    const result = value(tab.id, address);
    return used().spent ? null : formatCellValue(result, tab.formats?.[columnName(settled.at.col)], locale) || null;
  }, [settled, tabs, tab, locale]);
  const used = useMemo(() => (editing ? usedBoxes(editing.text, { id: editing.tab }, tab) : []), [editing, tab]);
  const commit = (move?: { row: number; col: number }) => {
    if (!editing) return;
    const { at, base } = editing, text = closed(editing.text);
    setEditing(null);
    if (editing.tab !== tab.id) return;
    if (text !== raw(at)) send([{ op: "set", tab: tab.id, at: cellAddress(at), values: [[text]] }], base);
    if (move) select({ row: rowBy(at.row, move.row), col: at.col + move.col });
    focusGrid();
  };
  /** Where the last step went, and whether it still has to be brought into view. */
  const stepped = useRef<{ place: SheetPlace; shown: boolean } | null>(null);
  useImperativeHandle(ref, () => ({
    stepChange(direction) {
      const last = stepped.current?.place;
      const place = nextChange(sheet, since, { tab: tab.id, at: active }, direction, !(last?.tab === tab.id && last.at.row === active.row && last.at.col === active.col));
      if (!place) return;
      if (editing) commit();
      stepped.current = { place, shown: false };
      setTabId(place.tab);
      setSelection({ anchor: place.at, focus: place.at });
    },
  }));
  // After the tab and its rows are drawn, since the cell may be in another tab or a row that a filter hides.
  useEffect(() => {
    const step = stepped.current;
    if (!step || step.shown || step.place.tab !== tab.id) return;
    if (hides(step.place.at.row)) return filter.clear();
    step.shown = true;
    reveal(step.place.at);
  });
  const cancel = () => { setEditing(null); focusGrid(); };
  const clearSelection = () => {
    if (!canWrite) return;
    if (!visible) return send([{ op: "clear", tab: tab.id, range: boxRange(box) }]);
    const cells: Record<string, string> = {};
    for (const row of selectedRows()) for (let col = box.left; col <= box.right; col++) if (raw({ row, col }) !== "") cells[cellAddress({ row, col })] = "";
    if (Object.keys(cells).length) send([{ op: "set", tab: tab.id, cells }]);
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
    if (!visible) send([{ op: "style", tab: tab.id, range: boxRange(box), style }]);
    else {
      const cells: Record<string, SheetStyle | null> = {};
      for (const row of selectedRows()) for (let col = box.left; col <= box.right; col++) {
        const address = cellAddress({ row, col });
        const { bold, fill, align } = { ...tab.styles?.[address], ...style };
        cells[address] = bold || fill || align ? { ...(bold ? { bold } : {}), ...(fill ? { fill } : {}), ...(align ? { align } : {}) } : null;
      }
      send([{ op: "style", tab: tab.id, cells }]);
    }
    focusGrid();
  };
  const sortable = useMemo(() => sortBox(tab, active), [tab, active]);
  const sortBy = (order: "asc" | "desc") => {
    if (!sortable) return;
    send([{ op: "sort", tab: tab.id, range: boxRange(sortable), by: columnName(active.col), order }]);
    focusGrid();
  };
  const hold = (held: { rows?: number; columns?: number }) => {
    send([{ op: "freeze", tab: tab.id, ...held }]);
    focusGrid();
  };
  const activeStyle = tab.styles?.[cellAddress(active)];
  const summary = useMemo(() => {
    const { top, bottom, left, right } = bounds(selection);
    if (top === bottom && left === right) return null;
    const found = summarize(tabs.find((one) => one.id === tab.id)!, { top, bottom, left, right }, (address) => evaluator.value(tab.id, address), hides);
    return found.count > 1 ? found : null;
  }, [selection, tabs, tab.id, evaluator, hides]);

  const onGridKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (editing || event.target !== scroll.current) return;
    if (canWrite && (event.metaKey || event.ctrlKey) && !event.altKey) {
      const key = event.key.toLowerCase();
      const act = key === "z" ? (event.shiftKey ? editor.redo : editor.undo) : key === "y" ? editor.redo : key === "b" ? () => setStyle({ bold: activeStyle?.bold !== true }) : null;
      if (act) { event.preventDefault(); act(); return; }
    }
    if (event.key === "Escape" && failure) { event.preventDefault(); setHiddenError(cellAddress(active)); return; }
    const step: Record<string, [number, number]> = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
    const move = step[event.key];
    if (move) {
      event.preventDefault();
      const far = event.metaKey || event.ctrlKey;
      select({ row: far && move[0] ? (move[0] < 0 ? 0 : tab.rows - 1) : rowBy(active.row, move[0]), col: far && move[1] ? (move[1] < 0 ? 0 : tab.columns - 1) : active.col + move[1] }, event.shiftKey);
      return;
    }
    if (event.key === "Tab") { event.preventDefault(); select({ row: active.row, col: active.col + (event.shiftKey ? -1 : 1) }); return; }
    if (event.key === "Enter" || event.key === "F2") { event.preventDefault(); startEdit(); return; }
    if (event.key === "Delete" || event.key === "Backspace") { event.preventDefault(); clearSelection(); return; }
    if (event.key.length === 1 && !event.metaKey && !event.ctrlKey && !event.altKey) { event.preventDefault(); startEdit(event.key); }
  };
  const onEditKey = (event: KeyboardEvent<HTMLInputElement>) => {
    const names = hint?.names ?? [];
    if (names.length && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      setChoice((was) => (was + (event.key === "ArrowDown" ? 1 : names.length - 1)) % names.length);
    } else if (names.length && ((event.key === "Enter" && !event.shiftKey) || (event.key === "Tab" && !event.shiftKey))) {
      event.preventDefault();
      pickFunction(names[Math.min(choice, names.length - 1)]!);
    } else if (event.key === "Enter") { event.preventDefault(); commit({ row: event.shiftKey ? -1 : 1, col: 0 }); }
    else if (event.key === "Tab") { event.preventDefault(); commit({ row: 0, col: event.shiftKey ? -1 : 1 }); }
    else if (event.key === "Escape") { event.preventDefault(); cancel(); }
  };
  const onCopy = (event: ClipboardEvent<HTMLDivElement>) => {
    if (editing) return;
    event.preventDefault();
    const lines: string[] = [];
    for (const row of selectedRows()) {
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
    if (!visible) send([{ op: "set", tab: tab.id, at: cellAddress({ row: box.top, col: box.left }), values }]);
    else {
      const cells = values.flatMap((row, r) => row.map((v, c) => [cellAddress({ row: rowBy(box.top, r), col: box.left + c }), v] as const));
      if (indexOf(box.top) + values.length > visible.length) return;
      send([{ op: "set", tab: tab.id, cells: Object.fromEntries(cells) }]);
    }
    setSelection({ anchor: { row: box.top, col: box.left }, focus: { row: rowBy(box.top, values.length - 1), col: box.left + width - 1 } });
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
    { key: "asc", label: t("sheet.sort.asc"), disabled: !sortable, onSelect: () => sortBy("asc") },
    { key: "desc", label: t("sheet.sort.desc"), disabled: !sortable, onSelect: () => sortBy("desc") },
    { key: "filter", label: t("sheet.filter"), onSelect: () => setFiltering(true) },
    { key: "left", separatorBefore: true, label: t("sheet.column.insertLeft"), disabled: tab.columns >= SHEET_LIMITS.columns, onSelect: () => send([{ op: "insert_columns", tab: tab.id, at: columnName(col) }]) },
    { key: "right", label: t("sheet.column.insertRight"), disabled: tab.columns >= SHEET_LIMITS.columns, onSelect: () => send([{ op: "insert_columns", tab: tab.id, at: columnName(col + 1) }]) },
    { key: "format", label: t("sheet.column.format"), separatorBefore: true, submenu: formatItems(col) },
    heldColumns === col + 1 ? { key: "hold", label: t("sheet.hold.noColumns"), onSelect: () => hold({ columns: 0 }) }
      : { key: "hold", label: t("sheet.hold.columnsTo", { column: columnName(col) }), disabled: col >= SHEET_LIMITS.frozen.columns, onSelect: () => hold({ columns: col + 1 }) },
    { key: "delete", label: t("sheet.column.delete"), danger: true, separatorBefore: true, disabled: tab.columns <= 1, onSelect: () => send([{ op: "delete_columns", tab: tab.id, at: columnName(col) }]) },
  ];
  const rowMenu = (row: number): InlineMenuItem[] => [
    { key: "above", label: t("sheet.row.insertAbove"), disabled: tab.rows >= SHEET_LIMITS.rows, onSelect: () => send([{ op: "insert_rows", tab: tab.id, at: row + 1 }]) },
    { key: "below", label: t("sheet.row.insertBelow"), disabled: tab.rows >= SHEET_LIMITS.rows, onSelect: () => send([{ op: "insert_rows", tab: tab.id, at: row + 2 }]) },
    heldRows === row + 1 ? { key: "hold", label: t("sheet.hold.noRows"), separatorBefore: true, onSelect: () => hold({ rows: 0 }) }
      : { key: "hold", label: t("sheet.hold.rowsTo", { row: row + 1 }), separatorBefore: true, disabled: row >= SHEET_LIMITS.frozen.rows, onSelect: () => hold({ rows: row + 1 }) },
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
  const rowTop = (row: number) => {
    const index = indexOf(row), start = rows.getVirtualItems().find((item) => item.index === index)?.start ?? HEAD_H + index * ROW_H;
    return row < heldRows ? scrollTop + start : start;
  };
  const colLeft = (col: number) => (col < heldColumns ? scrollLeft : 0) + left(col);
  /** Under a cell, or above it when the space below is short, and inside the part of the grid that shows. */
  const besideCell = (at: CellPosition) => {
    const top = rowTop(at.row), view = scroll.current;
    const above = view !== null && view.clientHeight > 0 && top - scrollTop + ROW_H + HINT_H > view.clientHeight && top - scrollTop > HINT_H;
    const most = view && view.clientWidth > 0 ? scrollLeft + view.clientWidth - HINT_W - 16 : Infinity;
    return { left: Math.max(scrollLeft + NUM_W, Math.min(colLeft(at.col), most)), top: above ? top - 6 : top + ROW_H + 6, ...(above ? { transform: "translateY(-100%)" } : {}) };
  };
  /** Beside a cell, so the cells above and below stay in reach; under it when neither side has room. */
  const nextToCell = (at: CellPosition) => {
    const view = scroll.current, left = colLeft(at.col), right = colLeft(at.col + 1), end = view && view.clientWidth > 0 ? scrollLeft + view.clientWidth : Infinity;
    const side = right + HINT_W + 16 <= end ? right + 6 : left - HINT_W - 6 >= scrollLeft + NUM_W ? left - HINT_W - 6 : null;
    if (side === null) return besideCell(at);
    const top = rowTop(at.row), low = view !== null && view.clientHeight > 0 && top - scrollTop + HINT_H > view.clientHeight;
    return { left: side, top: low ? top + ROW_H : top, ...(low ? { transform: "translateY(-100%)" } : {}) };
  };
  const failure = useMemo(() => {
    const address = cellAddress(active), text = tab.cells[address]?.v ?? "";
    if (editing || box.top !== box.bottom || box.left !== box.right || !isFormula(text)) return null;
    const error = evaluator.value(tab.id, address);
    if (!(error instanceof FormulaError)) return null;
    let left = SOURCE_CELLS;
    for (const one of usedBoxes(text, tab, tab)) {
      for (let row = one.top; row <= one.bottom && left > 0; row++) for (let col = one.left; col <= one.right && left-- > 0; col++) {
        const cell = cellAddress({ row, col }), value = cell === address ? null : evaluator.value(tab.id, cell);
        if (value instanceof FormulaError && value.code === error.code) return { error, lost: false, source: cell };
      }
    }
    return { error, lost: error.code === "#REF!" && text.includes("#REF!"), source: null };
  }, [active, box.top, box.bottom, box.left, box.right, editing, tab, evaluator]);
  const filterMenu = <SheetFilterMenu filter={filter} col={active.col} column={columnName(active.col)} open={filtering} onOpen={setFiltering} />;
  const activeText = editing ? editing.text : raw(active);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {canWrite ? (
        // An open edit is saved before a tool runs, or it would be saved over what the tool did.
        <div onClickCapture={() => commit()}><SheetToolbar format={formatOf(active.col)} style={activeStyle} align={activeStyle?.align ?? (alignsRight(shown(active).value) ? "right" : "left")}
          history={editor} onSort={sortable ? sortBy : null} held={{ rows: heldRows, columns: heldColumns }} onHold={hold} onFunction={startFunction} filter={filterMenu} onFormat={setFormat} onDecimals={setDecimals} onStyle={setStyle} /></div>
      ) : <div className="flex border-b border-hairline/40 px-2 py-1">{filterMenu}</div>}
      <div className="flex items-center gap-2 border-b border-hairline/40 px-3 py-1.5">
        <span data-sheet-address className="w-14 shrink-0 rounded bg-ink/[0.04] px-2 py-0.5 text-center font-mono text-[12px] text-ink-secondary">{cellAddress(active)}</span>
        <span aria-hidden className="text-[13px] italic text-ink-tertiary">fx</span>
        <input ref={bar} data-sheet-formula value={activeText} readOnly={!canWrite} aria-label={t("sheet.formulaBar")} dir="auto"
          onChange={(event) => typed(event.target)} onSelect={(event) => moved(event.currentTarget)}
          onKeyDown={onEditKey}
          className="min-w-0 flex-1 rounded bg-transparent px-1 py-0.5 font-mono text-[13px] text-ink outline-none focus:bg-ink/[0.04]" />
      </div>
      <div ref={scroll} role="grid" aria-label={t("sheet.gridLabel", { tab: tab.name })} aria-rowcount={tab.rows} aria-colcount={tab.columns} tabIndex={0}
        aria-activedescendant={`sheet-cell-${cellAddress(active)}`} data-sheet-grid
        onKeyDown={onGridKey} onCopy={onCopy} onPaste={onPaste}
        className="group/grid relative min-h-0 flex-1 overflow-auto">
        <div style={{ height: rows.getTotalSize(), width: cols.getTotalSize() }} className="relative">
          {rows.getVirtualItems().map((row) => cols.getVirtualItems().map((col) => {
            const at = { row: rowAt(row.index), col: col.index };
            const heldRow = at.row < heldRows, heldCol = at.col < heldColumns;
            const { text, value } = shown(at);
            const inside = inBox(box, at), style = tab.styles?.[cellAddress(at)], cell = tab.cells[cellAddress(at)];
            const marked = changedByBot(cell, since);
            const isActive = at.row === active.row && col.index === active.col;
            const tinted = editing ? used.some((one) => inBox(one, at)) : inside && !isActive;
            const layers = [tinted ? SELECTED_TINT : null, value instanceof FormulaError ? ERROR_TINT : null, fillColor(style?.fill)].filter((color) => color != null).map((color) => `linear-gradient(${color},${color})`);
            return (
              <div key={`${row.index}:${col.index}`} id={`sheet-cell-${cellAddress(at)}`} role="gridcell" aria-selected={inside}
                data-cell={cellAddress(at)} data-changed={marked || undefined}
                onPointerDown={(event) => {
                  if (event.button !== 0) return;
                  if (editing && (hint?.takesCell || picked)) { event.preventDefault(); pointing.current = at; pickCells(at, at); return; }
                  if (editing) commit(); select(at, event.shiftKey); focusGrid(); dragging.current = event.pointerType === "mouse"; }}
                onPointerEnter={() => { if (pointing.current) { if (editing) pickCells(pointing.current, at); } else if (dragging.current) select(at, true); }}
                onDoubleClick={() => startEdit()}
                style={{ top: heldRow ? scrollTop + row.start : row.start, left: heldCol ? scrollLeft + col.start : col.start, width: col.size, height: row.size,
                  backgroundImage: layers.length ? layers.join(",") : undefined, color: fillText(style?.fill) }}
                className={cn("absolute select-none truncate border-b border-e border-hairline/30 px-1.5 text-[13px] leading-[27px] text-ink",
                  alignClass(style?.align, alignsRight(value)), alignsRight(value) && "tabular-nums", style?.bold && "font-semibold",
                  marked && !isActive && "shadow-[inset_0_0_0_2px_var(--color-success)]",
                  (heldRow || heldCol) && "bg-panel", heldRow && heldCol ? "z-[3]" : heldRow || heldCol ? "z-[2]" : isActive && "z-[1]",
                  heldRow && at.row === heldRows - 1 && "border-b-ink/30", heldCol && at.col === heldColumns - 1 && "border-e-ink/30", isActive && "outline outline-2 -outline-offset-1 outline-ink/40 group-focus-within/grid:outline-accent")}>
                {text}
              </div>
            );
          }))}
          {editing && (
            <input ref={input} value={editing.text} dir="auto" aria-label={t("sheet.editCell", { cell: cellAddress(editing.at) })}
              onChange={(event) => typed(event.target)} onSelect={(event) => moved(event.currentTarget)} onKeyDown={onEditKey} onBlur={() => commit()}
              style={{ top: rowTop(editing.at.row), left: colLeft(editing.at.col), width: Math.max(widthOf(editing.at.col), 160), height: ROW_H }}
              className="absolute z-[4] bg-panel px-1.5 text-[13px] text-ink shadow-[inset_0_0_0_2px_var(--color-accent)] outline-none" />
          )}
          {editing && hint && isFormula(`${editing.text} `) && <FormulaHintCard hint={hint} choice={choice} now={nowShows} style={besideCell(editing.at)} onPick={pickFunction} />}
          {failure && !hideError && (
            <CellErrorCard error={failure.error} lost={failure.lost} source={failure.source} style={nextToCell(active)}
              onUndo={canWrite && failure.lost && editor.undoesDelete ? editor.undo : undefined} onEdit={canWrite ? () => startEdit() : undefined}
              onGoTo={(cell) => { select(parseCellAddress(cell)!); focusGrid(); }}
              onAsk={canWrite && onAsk ? () => onAsk(t("sheet.error.askText", { cell: cellAddress(active), title: sheet.title, code: failure.error.code })) : undefined} />
          )}
          <div className="absolute start-0 z-[7] flex" style={{ top: scrollTop, height: HEAD_H, width: cols.getTotalSize() }}>
            <div className="absolute start-0 top-0 z-[2] border-b border-e border-hairline/40 bg-raised" style={{ left: scrollLeft, width: NUM_W, height: HEAD_H }} />
            {cols.getVirtualItems().map((col) => (
              <div key={col.index} role="columnheader" data-column={columnName(col.index)} style={{ left: colLeft(col.index), width: col.size, height: HEAD_H }}
                className={cn("absolute top-0 flex select-none items-center justify-center border-b border-e border-hairline/40 bg-raised text-[12px] font-medium text-ink-secondary",
                  col.index < heldColumns && "z-[1]",
                  col.index >= box.left && col.index <= box.right && "bg-[linear-gradient(color-mix(in_srgb,var(--color-accent)_15%,transparent),color-mix(in_srgb,var(--color-accent)_15%,transparent))] text-ink")}
                onPointerDown={(event) => { if ((event.target as HTMLElement).closest("button,[data-resize]")) return; setSelection({ anchor: { row: 0, col: col.index }, focus: { row: tab.rows - 1, col: col.index } }); focusGrid(); }}>
                {columnName(col.index)}
                {filter.has(col.index) && <ListFilter size={12} aria-label={t("sheet.filter.on")} className="ms-1 text-accent" />}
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
          {rows.getVirtualItems().map((item) => ({ index: rowAt(item.index), size: item.size })).map((row) => (
            <div key={row.index} role="rowheader" data-row={row.index + 1} style={{ top: rowTop(row.index), left: scrollLeft, width: NUM_W, height: row.size }}
              className={cn("absolute flex select-none items-center justify-center border-b border-e border-hairline/40 bg-raised text-[12px] text-ink-secondary",
                row.index < heldRows ? "z-[6]" : "z-[5]",
                row.index >= box.top && row.index <= box.bottom && "bg-[linear-gradient(color-mix(in_srgb,var(--color-accent)_15%,transparent),color-mix(in_srgb,var(--color-accent)_15%,transparent))] text-ink", canWrite && row.index === active.row && "justify-start ps-1.5")}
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
      {visible && (
        <div data-sheet-filtered role="status" className="flex shrink-0 items-center gap-2 px-3 text-[12px] leading-4 text-ink-secondary">
          <span>{t("sheet.filter.showing", { showing: filter.showing, total: filter.total })}</span>
          <button type="button" className="ui-button ui-button-sm" onClick={filter.clear}>{t("sheet.filter.clear")}</button>
        </div>
      )}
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
