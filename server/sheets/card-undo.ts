import { filledCount, type SheetAuthor, type SheetCell, type SheetFormat, type SheetOp, type SheetStyle, type SheetTab } from "../../shared/sheet.ts";
import { applySheetOps } from "./ops.ts";

/** What one address or column showed before the change, and what the change left there. */
type Pair<T> = [was: T | null, left: T | null];
type Pairs<T> = Record<string, Pair<T>>;
interface TabChange { cells: Pairs<string>; styles: Pairs<SheetStyle>; formats: Pairs<SheetFormat>; widths: Pairs<number>;
  /** The change each cell's earlier value came from. After this change is taken back, the value counts as written then,
   * so an earlier change can still be taken back too. */
  from: Record<string, [seq: number, v: string]>;
  /** The tab's `moved` before this change, when the change moved it. */
  moved?: number }

/** A bot's change as its chat card can take it back. `inverse` undoes its tab, row and column changes; the pairs are at
 * the addresses that hold after `inverse`. */
export interface CardChange { inverse: SheetOp[]; tabs: Record<string, TabChange>;
  /** What this change named the tabs it renamed. */
  names: Record<string, string>;
  title?: [was: string, left: string] }

const FIELDS = ["cells", "styles", "formats", "widths"] as const;
const ANYONE: SheetAuthor = { kind: "person", id: "" };
/** One text per value, whatever order its fields were set in. */
const key = (value: unknown): string => (value === undefined || value === null || value === "" ? ""
  : typeof value === "object" ? JSON.stringify(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : JSON.stringify(value));
const filled = (tabs: readonly SheetTab[]) => tabs.reduce((sum, tab) => sum + filledCount(tab), 0);
const broken = (tabs: readonly SheetTab[]) => tabs.reduce((sum, tab) => sum + Object.values(tab.cells).filter((cell) => cell.v.includes("#REF!")).length, 0);
/** The change a cell's value was written in. */
const wroteAt = (cell: SheetCell) => cell.from ?? cell.seq;
const mapOf = (tab: SheetTab | undefined, field: (typeof FIELDS)[number]): Record<string, unknown> =>
  field === "cells" ? Object.fromEntries(Object.entries(tab?.cells ?? {}).map(([at, cell]) => [at, cell.v])) : (tab?.[field] ?? {});

/** Undo makes its own checks, so nothing here is refused as changed by someone else. */
function apply(tabs: readonly SheetTab[], ops: readonly SheetOp[], author: SheetAuthor, seq: number) {
  return applySheetOps(tabs, ops, {
    author, seq, base: Number.MAX_SAFE_INTEGER, current: Number.MAX_SAFE_INTEGER, newTabId: () => "", hadTab: () => true, cellsPerWrite: Infinity, stylesPerWrite: Infinity,
  });
}

/** Null when the change to tabs, rows or columns can't be taken back in one step. */
export function cardChange(before: readonly SheetTab[], after: readonly SheetTab[], inverse: readonly SheetOp[], title?: [string, string]): CardChange | null {
  const reached = apply(after, inverse, ANYONE, 0);
  if (!reached.ok) return null;
  const tabs: CardChange["tabs"] = {};
  for (const was of before) {
    const now = reached.tabs.find((tab) => tab.id === was.id);
    if (!now) return null;
    const change: TabChange = { cells: {}, styles: {}, formats: {}, widths: {}, from: {} };
    for (const field of FIELDS) {
      const from = mapOf(was, field), to = mapOf(now, field), pairs = change[field] as Pairs<unknown>;
      for (const at of new Set([...Object.keys(from), ...Object.keys(to)])) if (key(from[at]) !== key(to[at])) pairs[at] = [from[at] ?? null, to[at] ?? null];
    }
    // Seq 0 marks what `inverse` itself wrote, such as formulas it moved.
    for (const [at, cell] of Object.entries(was.cells)) if (cell.v !== "" && (change.cells[at] || now.cells[at]?.seq === 0)) change.from[at] = [wroteAt(cell), cell.v];
    const moved = after.find((tab) => tab.id === was.id)?.moved ?? 0;
    if (moved !== (was.moved ?? 0)) change.moved = was.moved ?? 0;
    if (change.moved !== undefined || Object.keys(change.from).length || FIELDS.some((field) => Object.keys(change[field]).length)) tabs[was.id] = change;
  }
  const renamed = new Set(inverse.flatMap((op) => (op.op === "rename_tab" ? [op.tab] : [])));
  const names = Object.fromEntries(after.filter((tab) => renamed.has(tab.id)).map((tab) => [tab.id, tab.name]));
  return { inverse: [...inverse], tabs, names, ...(title && title[0] !== title[1] ? { title } : {}) };
}

/** Two changes of one bot in a row, as one: `next` was made to what `first` left. `before` is the sheet between them. */
export function joinChanges(first: CardChange, next: { before: readonly SheetTab[]; after: readonly SheetTab[]; inverse: readonly SheetOp[]; title?: [string, string] }): CardChange | null {
  const back = undoCard(next.before, first, { author: ANYONE, seq: 0, last: Infinity });
  if (!back.ok || back.skipped > 0) return null;
  const title: [string, string] | undefined = first.title || next.title ? [(first.title ?? next.title!)[0], (next.title ?? first.title!)[1]] : undefined;
  return cardChange(back.tabs, next.after, [...next.inverse, ...first.inverse], title);
}

export type CardUndone =
  | { ok: true; tabs: SheetTab[]; restored: number; skipped: number; pruned: number }
  /** Rows, columns or tabs that this change made or removed were used since. */
  | { ok: false };

/** Takes a change back in the sheet as it is now. `last` is the newest seq of the change: what someone changed after it
 * stays as it is, and is counted in `skipped`. */
export function undoCard(tabs: readonly SheetTab[], change: CardChange, context: { author: SheetAuthor; seq: number; last: number }): CardUndone {
  const { author, seq, last } = context;
  for (const op of change.inverse) {
    if (op.op === "add_tab") continue;
    const tab = tabs.find((one) => one.id === op.tab);
    // A tab that `inverse` itself brings back is not in the sheet yet.
    if (!tab) {
      if (change.inverse.some((one) => one.op === "add_tab" && one.id === op.tab)) continue;
      return { ok: false };
    }
    if (op.op === "rename_tab" ? tab.name !== change.names[tab.id] : op.op !== "delete_tab" && (tab.moved ?? 0) > last) return { ok: false };
  }
  // Security: taking back a new row, column or tab deletes it, so nothing someone wrote since may be in it or name it.
  if (change.inverse.some((op) => op.op.startsWith("delete"))) {
    const later = tabs.map((tab) => ({ ...tab, styles: {}, cells: Object.fromEntries(Object.entries(tab.cells).filter(([, cell]) => wroteAt(cell) > last && cell.v !== "")) }));
    const kept = apply(later, change.inverse, author, seq);
    if (!kept.ok || filled(kept.tabs) !== filled(later) || broken(kept.tabs) !== broken(later)) return { ok: false };
  }
  const reached = apply(tabs, change.inverse, author, seq);
  if (!reached.ok) return { ok: false };
  const ops: SheetOp[] = [], back = new Set<string>();
  let restored = change.inverse.length, skipped = 0;
  for (const [id, pairs] of Object.entries(change.tabs)) {
    const was = tabs.find((tab) => tab.id === id), now = reached.tabs.find((tab) => tab.id === id);
    const moved = !now || (was?.moved ?? 0) > last;
    for (const field of FIELDS) {
      const current = mapOf(now, field), earlier: Record<string, unknown> = {};
      for (const [at, [before, left]] of Object.entries(pairs[field] as Pairs<unknown>)) {
        if (moved || key(current[at]) !== key(left)) skipped++;
        else earlier[at] = before;
      }
      const entries = Object.entries(earlier);
      if (!entries.length) continue;
      restored += entries.length;
      if (field === "cells") for (const [at] of entries) back.add(`${id}!${at}`);
      if (field === "cells") ops.push({ op: "set", tab: id, cells: Object.fromEntries(entries.map(([at, v]) => [at, (v ?? "") as string])) });
      else if (field === "styles") ops.push({ op: "style", tab: id, cells: earlier as Record<string, SheetStyle | null> });
      else if (field === "formats") for (const [columns, format] of entries) ops.push({ op: "format", tab: id, columns, format: format as SheetFormat | null });
      else for (const [column, width] of entries) ops.push({ op: "width", tab: id, column, width: width as number | null });
    }
  }
  const done = apply(reached.tabs, ops, author, seq);
  if (done.ok) {
    for (const tab of done.tabs) {
      const pairs = change.tabs[tab.id];
      if (!pairs) continue;
      for (const [at, [from, v]] of Object.entries(pairs.from)) {
        const cell = tab.cells[at];
        if (cell?.seq === seq && cell.v === v && (!pairs.cells[at] || back.has(`${tab.id}!${at}`))) cell.from = from;
      }
      if (pairs.moved !== undefined && (tabs.find((one) => one.id === tab.id)?.moved ?? 0) <= last) tab.moved = pairs.moved;
    }
  }
  return done.ok ? { ok: true, tabs: done.tabs, restored, skipped, pruned: Math.max(reached.pruned, done.pruned) } : { ok: false };
}
