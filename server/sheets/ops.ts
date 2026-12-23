import { dropSheetIn, isFormula, renameSheetIn, shiftIn } from "../../shared/sheet-formula.ts";
import {
  cellAddress,
  cellInput,
  columnIndex,
  columnName,
  parseCellAddress,
  parseCellRange,
  SHEET_FORMATS,
  SHEET_LIMITS as L,
  filledCount,
  type SheetAuthor,
  type SheetFormat,
  type SheetTab,
} from "../../shared/sheet.ts";
import type { Refusal } from "../documents/ops.ts";

export type { Refusal };

export type SheetApplyResult =
  /** `pruned`: the newest seq of a cleared cell dropped by this write, else 0. */
  | { ok: true; tabs: SheetTab[]; cells: number; shape: number; addedTabs: string[]; pruned: number }
  | { ok: false; refused: Refusal[] };

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const same = (a: SheetAuthor, b: SheetAuthor) => a.kind === b.kind && a.id === b.id;
const DEFAULT_SIZE = { rows: 100, columns: 26 };
const MAX_SHIFT = 1_000;
const CHANGED = "Someone else changed this after your last read. Read it again.";
/** Characters of formulas one write may rewrite as tabs are renamed or deleted and rows or columns move, after its first
 * such change, which always runs. */
const REWRITE_BUDGET = 1_000_000;

/** A tab name as the sheet keeps it, or a string that says what is wrong. */
export function cleanTabName(input: unknown): string | { error: string } {
  if (typeof input !== "string") return { error: "name is a text." };
  const name = input.replace(/\s+/g, " ").trim();
  if (!name || name.length > L.tabName) return { error: `A tab name has 1 to ${L.tabName} characters.` };
  // As a spreadsheet: these would break a reference such as 'Name'!A1.
  if (/[[\]*?/\\:!]/.test(name) || /^'|'$/.test(name)) return { error: "A tab name can't hold [ ] * ? / \\ : ! or start or end with '." };
  return name;
}

function cleanFormat(input: unknown): SheetFormat | null | string {
  if (input === null) return null;
  if (!record(input) || typeof input.kind !== "string" || !(SHEET_FORMATS as readonly string[]).includes(input.kind)) return `format is null or {kind: ${SHEET_FORMATS.join("|")}, decimals?, currency?}.`;
  const format: SheetFormat = { kind: input.kind as SheetFormat["kind"] };
  if (input.decimals !== undefined) {
    if (typeof input.decimals !== "number" || !Number.isInteger(input.decimals) || input.decimals < 0 || input.decimals > 6) return "decimals is 0 to 6.";
    format.decimals = input.decimals;
  }
  if (input.currency !== undefined) {
    if (typeof input.currency !== "string" || !/^[A-Z]{3}$/.test(input.currency)) return "currency is a three-letter code such as IDR or USD.";
    format.currency = input.currency;
  }
  return format;
}

const count = (value: unknown): number | null => (value === undefined ? 1 : typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= MAX_SHIFT ? value : null);

/** Applies a batch of ops to a sheet's tabs: all of them, or none when any is refused. A cell or tab someone else changed
 * after `base` (or the op's own `seen`) is refused, so a write never overwrites what its writer has not read. */
export function applySheetOps(
  input: readonly SheetTab[],
  ops: readonly unknown[],
  context: { author: SheetAuthor; seq: number; base: number; current: number; newTabId: () => string; keepClearedSince?: number },
): SheetApplyResult {
  const { author, seq, base } = context;
  const tabs: SheetTab[] = structuredClone(input) as SheetTab[];
  const refused: Refusal[] = [];
  const addedTabs: string[] = [];
  let cells = 0, shape = 0, written = 0, rewritten = 0, rewrites = 0;

  const othersChangedCell = (tab: SheetTab, address: string, check: number) => {
    const cell = tab.cells[address];
    return Boolean(cell && cell.seq > check && !same(cell.by, author));
  };
  const othersChangedTab = (tab: SheetTab, check: number) =>
    (tab.seq > check && !same(tab.by, author)) || Object.values(tab.cells).some((cell) => cell.seq > check && !same(cell.by, author));
  /** Rewrites the formulas that may name `tabName` (or sit in `own`), or says why it can't. A rewritten cell keeps the
   * author who changed it after `check`, so their edit is still guarded against this writer's older writes. */
  const rewriteAll = (check: number, tabName: string, each: (formula: string, here: SheetTab) => string, own?: SheetTab): string | null => {
    const names = [tabName.toLowerCase(), tabName.toLowerCase().replace(/'/g, "''")];
    const first = rewrites++ === 0;
    for (const tab of tabs) {
      for (const [address, cell] of Object.entries(tab.cells)) {
        if (!isFormula(cell.v)) continue;
        if (tab !== own && !names.some((name) => cell.v.toLowerCase().includes(name))) continue;
        rewritten += cell.v.length;
        if (!first && rewritten > REWRITE_BUDGET) return "This write moves too many formulas at once. Send its tab and row or column changes in smaller writes.";
        const next = each(cell.v, tab);
        if (next === cell.v) continue;
        if (next.length > L.cell) return `The formula in ${address} would grow past ${L.cell} characters.`;
        tab.cells[address] = { v: next, seq, by: cell.seq > check && !same(cell.by, author) ? cell.by : author };
      }
    }
    return null;
  };
  const touch = (tab: SheetTab) => {
    tab.seq = seq;
    tab.by = author;
  };

  ops.forEach((raw, index) => {
    const refuse = (code: string, message: string, id?: string) => void refused.push({ index, code, message, ...(id ? { id } : {}) });
    if (!record(raw) || typeof raw.op !== "string") return refuse("bad_op", "Each op is an object with op.");
    const tab = typeof raw.tab === "string" ? tabs.find((one) => one.id === raw.tab) : undefined;
    const needsTab = raw.op !== "add_tab";
    if (needsTab && !tab) return refuse("tab_not_found", "tab is the id of a tab of this sheet, such as t1. Read the sheet to see them.", typeof raw.tab === "string" ? raw.tab.slice(0, 12) : undefined);
    const seen = raw.seen;
    if (seen !== undefined && (typeof seen !== "number" || !Number.isInteger(seen) || seen < 0)) return refuse("bad_op", "seen is the newest @seq of the cells you read.");
    // Security: a seen above the sheet's own change would make every cell look already read.
    if (typeof seen === "number" && seen > context.current) return refuse("bad_seq", `seen ${seen} is newer than the sheet (${context.current}). Read it again.`);
    if (seen !== undefined && raw.op === "add_tab") return refuse("bad_op", "add_tab takes no seen.");
    const check = typeof seen === "number" ? seen : base;
    // Security: seen names what the writer read, so it can't be newer than the newest of the cells it changes or the tab's
    // own @seq; for a change of shape, than the newest of the whole tab.
    const newest = (addresses: Iterable<string>) => {
      let top = tab!.seq;
      for (const address of addresses) top = Math.max(top, tab!.cells[address]?.seq ?? -1);
      return top;
    };
    const seenFits = (addresses: Iterable<string>) => typeof seen !== "number" || seen <= newest(addresses);
    if (raw.op !== "set" && raw.op !== "clear" && raw.op !== "add_tab" && !seenFits(Object.keys(tab!.cells))) {
      return refuse("bad_seq", "seen is newer than anything in this tab. Put the newest @seq you read in it.");
    }
    // A change of shape by someone else moves cells, so a write from before it would land in the wrong ones.
    const shapeMoved = () => tab!.seq > check && !same(tab!.by, author);

    switch (raw.op) {
      case "set": {
        const at = typeof raw.at === "string" ? parseCellAddress(raw.at) : null;
        if (!at) return refuse("bad_op", "at is a cell address such as A1.");
        if (!Array.isArray(raw.values) || raw.values.some((row) => !Array.isArray(row))) return refuse("bad_op", "values is an array of rows, each an array of cell values.");
        const rows = raw.values as unknown[][];
        const width = Math.max(0, ...rows.map((row) => row.length));
        if (at.row + rows.length > L.rows || at.col + width > L.columns) return refuse("too_big", `A tab has at most ${L.rows} rows and ${L.columns} columns.`);
        const plan: Array<[string, string]> = [];
        for (let r = 0; r < rows.length; r++) {
          for (let c = 0; c < rows[r]!.length; c++) {
            const value = cellInput(rows[r]![c]);
            if (value === null) return refuse("bad_op", "A cell value is a text, a number, true/false or null.");
            if (value.length > L.cell) return refuse("too_big", `A cell holds at most ${L.cell} characters.`);
            plan.push([cellAddress({ row: at.row + r, col: at.col + c }), value]);
          }
        }
        written += plan.length;
        if (written > L.cellsPerWrite) return refuse("too_big", `One write fills at most ${L.cellsPerWrite} cells.`);
        if (!seenFits(plan.map(([address]) => address))) return refuse("bad_seq", "seen is newer than every cell this op changes. Put the newest @seq of the cells you read.");
        if (shapeMoved()) return refuse("sheet_changed", `${CHANGED} Rows or columns of this tab moved.`, tab!.id);
        const blocked = plan.filter(([address]) => othersChangedCell(tab!, address, check)).map(([address]) => address);
        if (blocked.length) return refuse("sheet_changed", `${CHANGED} Cells: ${blocked.slice(0, 20).join(", ")}${blocked.length > 20 ? "…" : ""}.`, blocked[0]);
        for (const [address, value] of plan) {
          if ((tab!.cells[address]?.v ?? "") === value) continue;
          tab!.cells[address] = { v: value, seq, by: author };
          cells++;
        }
        tab!.rows = Math.max(tab!.rows, at.row + rows.length);
        tab!.columns = Math.max(tab!.columns, at.col + width);
        return;
      }
      case "clear": {
        const range = typeof raw.range === "string" ? parseCellRange(raw.range, tab!.rows) : null;
        if (!range) return refuse("bad_op", "range is A1:C9, one cell such as B2, or whole columns such as B:C.");
        const inside = Object.keys(tab!.cells).filter((address) => {
          if (tab!.cells[address]!.v === "") return false;
          const p = parseCellAddress(address)!;
          return p.row >= range.from.row && p.row <= range.to.row && p.col >= range.from.col && p.col <= range.to.col;
        });
        if (!seenFits(inside)) return refuse("bad_seq", "seen is newer than every cell this op clears. Put the newest @seq of the cells you read.");
        if (shapeMoved()) return refuse("sheet_changed", `${CHANGED} Rows or columns of this tab moved.`, tab!.id);
        const blocked = inside.filter((address) => othersChangedCell(tab!, address, check));
        if (blocked.length) return refuse("sheet_changed", `${CHANGED} Cells: ${blocked.slice(0, 20).join(", ")}${blocked.length > 20 ? "…" : ""}.`, blocked[0]);
        written += inside.length;
        if (written > L.cellsPerWrite) return refuse("too_big", `One write fills or clears at most ${L.cellsPerWrite} cells.`);
        for (const address of inside) tab!.cells[address] = { v: "", seq, by: author };
        cells += inside.length;
        return;
      }
      case "add_tab": {
        if (tabs.length >= L.tabs) return refuse("too_big", `A sheet has at most ${L.tabs} tabs.`);
        let name: string;
        if (raw.name === undefined) {
          let n = tabs.length + 1;
          while (tabs.some((one) => one.name.toLowerCase() === `sheet${n}`)) n++;
          name = `Sheet${n}`;
        } else {
          const cleaned = cleanTabName(raw.name);
          if (typeof cleaned !== "string") return refuse("bad_op", cleaned.error);
          name = cleaned;
        }
        if (tabs.some((one) => one.name.toLowerCase() === name.toLowerCase())) return refuse("bad_op", `A tab is already named ${name}.`);
        const rows = raw.rows === undefined ? DEFAULT_SIZE.rows : raw.rows, columns = raw.columns === undefined ? DEFAULT_SIZE.columns : raw.columns;
        if (typeof rows !== "number" || !Number.isInteger(rows) || rows < 1 || rows > L.rows) return refuse("bad_op", `rows is 1 to ${L.rows}.`);
        if (typeof columns !== "number" || !Number.isInteger(columns) || columns < 1 || columns > L.columns) return refuse("bad_op", `columns is 1 to ${L.columns}.`);
        const id = context.newTabId();
        tabs.push({ id, name, rows, columns, cells: {}, seq, by: author });
        addedTabs.push(id);
        shape++;
        return;
      }
      case "rename_tab": {
        const cleaned = cleanTabName(raw.name);
        if (typeof cleaned !== "string") return refuse("bad_op", cleaned.error);
        if (tabs.some((one) => one !== tab && one.name.toLowerCase() === cleaned.toLowerCase())) return refuse("bad_op", `A tab is already named ${cleaned}.`);
        if (tab!.seq > check && !same(tab!.by, author)) return refuse("sheet_changed", CHANGED, tab!.id);
        const from = tab!.name;
        if (from === cleaned) return;
        const failed = rewriteAll(check, from, (formula) => renameSheetIn(formula, from, cleaned));
        if (failed) return refuse("too_big", failed, tab!.id);
        tab!.name = cleaned;
        touch(tab!);
        shape++;
        return;
      }
      case "delete_tab": {
        if (tabs.length === 1) return refuse("bad_op", "A sheet keeps at least one tab.");
        if (othersChangedTab(tab!, check)) return refuse("sheet_changed", CHANGED, tab!.id);
        tabs.splice(tabs.indexOf(tab!), 1);
        const failed = rewriteAll(check, tab!.name, (formula) => dropSheetIn(formula, tab!.name));
        if (failed) return refuse("too_big", failed, tab!.id);
        shape++;
        return;
      }
      case "insert_rows": case "delete_rows": case "insert_columns": case "delete_columns": {
        const rowsOp = raw.op.endsWith("rows"), inserting = raw.op.startsWith("insert");
        const n = count(raw.count);
        if (n === null) return refuse("bad_op", `count is 1 to ${MAX_SHIFT}.`);
        const atIndex = rowsOp
          ? (typeof raw.at === "number" && Number.isInteger(raw.at) && raw.at >= 1 ? raw.at - 1 : null)
          : (typeof raw.at === "string" ? columnIndex(raw.at) : null);
        if (atIndex === null) return refuse("bad_op", rowsOp ? "at is a row number, 1 for the first row." : "at is a column letter such as C.");
        const size = rowsOp ? tab!.rows : tab!.columns, limit = rowsOp ? L.rows : L.columns;
        if (atIndex >= size + (inserting ? 1 : 0)) return refuse("bad_op", `at is past the end of the tab (${rowsOp ? `${size} rows` : `${size} columns`}).`);
        if (inserting && size + n > limit) return refuse("too_big", `A tab has at most ${limit} ${rowsOp ? "rows" : "columns"}.`);
        if (!inserting && size - Math.min(n, size - atIndex) < 1) return refuse("bad_op", `A tab keeps at least one ${rowsOp ? "row" : "column"}.`);
        if (othersChangedTab(tab!, check)) return refuse("sheet_changed", CHANGED, tab!.id);
        const gone = inserting ? 0 : Math.min(n, size - atIndex);
        const delta = inserting ? n : -gone;
        const moved: SheetTab["cells"] = {};
        for (const [address, cell] of Object.entries(tab!.cells)) {
          const p = parseCellAddress(address)!;
          const value = rowsOp ? p.row : p.col;
          if (!inserting && value >= atIndex && value < atIndex + gone) continue;
          const next = value >= atIndex ? value + delta : value;
          moved[cellAddress(rowsOp ? { row: next, col: p.col } : { row: p.row, col: next })] = cell;
        }
        tab!.cells = moved;
        if (!rowsOp) {
          for (const key of ["formats", "widths"] as const) {
            const map = tab![key] as Record<string, unknown> | undefined;
            if (!map) continue;
            const next: Record<string, unknown> = {};
            for (const [letter, value] of Object.entries(map)) {
              const col = columnIndex(letter)!;
              if (!inserting && col >= atIndex && col < atIndex + gone) continue;
              next[columnName(col >= atIndex ? col + delta : col)] = value;
            }
            (tab![key] as Record<string, unknown>) = next;
          }
        }
        if (rowsOp) tab!.rows += delta;
        else tab!.columns += delta;
        const failed = rewriteAll(check, tab!.name, (formula, here) => shiftIn(formula, { here: here.name, tab: tab!.name, axis: rowsOp ? "row" : "col", at: atIndex, count: delta }), tab!);
        if (failed) return refuse("too_big", failed, tab!.id);
        touch(tab!);
        shape++;
        return;
      }
      case "format": {
        const range = typeof raw.columns === "string" && /^[A-Za-z]{1,3}(?::[A-Za-z]{1,3})?$/.test(raw.columns) ? parseCellRange(raw.columns.includes(":") ? raw.columns : `${raw.columns}:${raw.columns}`, tab!.rows) : null;
        if (!range) return refuse("bad_op", "columns is one column such as B, or B:D.");
        const format = cleanFormat(raw.format);
        if (typeof format === "string") return refuse("bad_op", format);
        if (tab!.seq > check && !same(tab!.by, author)) return refuse("sheet_changed", CHANGED, tab!.id);
        const formats = { ...tab!.formats };
        for (let col = range.from.col; col <= Math.min(range.to.col, L.columns - 1); col++) {
          if (format) formats[columnName(col)] = format;
          else delete formats[columnName(col)];
        }
        tab!.formats = formats;
        touch(tab!);
        shape++;
        return;
      }
      case "width": {
        const col = typeof raw.column === "string" ? columnIndex(raw.column) : null;
        if (col === null || col >= L.columns) return refuse("bad_op", "column is a column letter such as B.");
        if (typeof raw.width !== "number" || !Number.isFinite(raw.width)) return refuse("bad_op", "width is in pixels.");
        tab!.widths = { ...tab!.widths, [columnName(col)]: Math.round(Math.min(L.width.max, Math.max(L.width.min, raw.width))) };
        return;
      }
      default:
        return refuse("bad_op", "op is set, clear, add_tab, rename_tab, delete_tab, insert_rows, delete_rows, insert_columns, delete_columns, format or width.");
    }
  });

  if (refused.length) return { ok: false, refused };
  let pruned = 0;
  const markers: Array<[SheetTab, string, number]> = [];
  for (const tab of tabs) {
    for (const [address, cell] of Object.entries(tab.cells)) if (cell.v === "") markers.push([tab, address, cell.seq]);
  }
  markers.sort((a, b) => b[2] - a[2]);
  markers.forEach(([tab, address, at], index) => {
    if (index < L.cleared && at >= (context.keepClearedSince ?? 0)) return;
    delete tab.cells[address];
    pruned = Math.max(pruned, at);
  });
  const filled = tabs.reduce((total, tab) => total + filledCount(tab), 0);
  if (filled > L.cells) return { ok: false, refused: [{ index: -1, code: "too_big", message: `A sheet holds at most ${L.cells} filled cells.` }] };
  return { ok: true, tabs, cells, shape, addedTabs, pruned };
}
