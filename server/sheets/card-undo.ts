import { filledCount, type SheetAuthor, type SheetCell, type SheetFormat, type SheetOp, type SheetStyle, type SheetTab } from "../../shared/sheet.ts";
import { applySheetOps } from "./ops.ts";

/** What one address or column showed before the change, and what the change left there. */
type Pair<T> = [was: T | null, left: T | null];
type Pairs<T> = Record<string, Pair<T>>;
interface TabChange { cells: Pairs<string>; styles: Pairs<SheetStyle>; formats: Pairs<SheetFormat>; widths: Pairs<number>; frozen: Pairs<number>;
  /** The change each cell's earlier value came from. After this change is taken back, the value counts as written then,
   * so an earlier change can still be taken back too. */
  from: Record<string, [seq: number, v: string]>;
  /** The tab's `moved` before this change, when the change moved it. */
  moved?: number;
  /** How often this change sorted the tab. Its `cells` then also hold what stayed the same in the rows it changed, since
   * those rows go back whole or not at all. */
  sorts?: number }

/** A bot's change as its chat card can take it back. `inverse` undoes its tab, row and column changes; the pairs are at
 * the addresses that hold after `inverse`. */
export interface CardChange { inverse: SheetOp[]; tabs: Record<string, TabChange>;
  /** What this change named the tabs it renamed. */
  names: Record<string, string>;
  title?: [was: string, left: string] }

const FIELDS = ["cells", "styles", "formats", "widths", "frozen"] as const;
const ANYONE: SheetAuthor = { kind: "person", id: "" };
/** One text per value, whatever order its fields were set in. */
const key = (value: unknown): string => (value === undefined || value === null || value === "" || value === 0 ? ""
  : typeof value === "object" ? JSON.stringify(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1))) : JSON.stringify(value));
const filled = (tabs: readonly SheetTab[]) => tabs.reduce((sum, tab) => sum + filledCount(tab), 0);
const broken = (tabs: readonly SheetTab[]) => tabs.reduce((sum, tab) => sum + Object.values(tab.cells).filter((cell) => cell.v.includes("#REF!")).length, 0);
/** The change a cell's value was written in. */
const wroteAt = (cell: SheetCell) => cell.from ?? cell.seq;
const valueAt = (tab: SheetTab | undefined, field: (typeof FIELDS)[number], at: string): unknown => (field === "cells" ? tab?.cells[at]?.v : (tab?.[field] as Record<string, unknown> | undefined)?.[at]);
/** Every address or column in `a` or `b` whose value differs. */
function differences(a: SheetTab, b: SheetTab, field: (typeof FIELDS)[number], found: (at: string, was: unknown, now: unknown) => void): void {
  const check = (at: string) => {
    const was = valueAt(a, field, at), now = valueAt(b, field, at);
    if (was !== now && key(was) !== key(now)) found(at, was, now);
  };
  const mine: Record<string, unknown> = a[field] ?? {};
  for (const at in mine) check(at);
  for (const at in b[field] ?? {}) if (mine[at] === undefined) check(at);
}

// Security: a change to rows, columns or tabs is taken back by going through every cell once per step, on the server's one
// thread. These limit steps times cells, for a card of its own and for one that more writes join.
const OWN_COST = 400_000, JOINED_COST = 40_000, LEAST_CELLS = 400;
type Sorts = Readonly<Record<string, number>>;
const cost = (inverse: readonly SheetOp[], sorts: Sorts, tabs: readonly SheetTab[]) =>
  (inverse.length + Object.values(sorts).reduce((sum, n) => sum + n, 0)) * Math.max(LEAST_CELLS, tabs.reduce((sum, tab) => sum + Object.keys(tab.cells).length, 0));

/** Undo makes its own checks, so nothing here is refused as changed by someone else. With `inPlace`, `tabs` change. */
function apply(tabs: readonly SheetTab[], ops: readonly SheetOp[], author: SheetAuthor, seq: number, inPlace = false) {
  return applySheetOps(tabs, ops, {
    author, seq, inPlace, base: Number.MAX_SAFE_INTEGER, current: Number.MAX_SAFE_INTEGER, newTabId: () => "", hadTab: () => true, cellsPerWrite: Infinity, stylesPerWrite: Infinity,
  });
}

const rowOf = (address: string) => address.replace(/^[A-Z]+/, "");
const rowsOf = (change: TabChange) => new Set([...Object.keys(change.cells), ...Object.keys(change.styles)].map(rowOf));

/** Null when the change to tabs, rows or columns can't be taken back in one step, or would hold up the server. */
export function cardChange(before: readonly SheetTab[], after: readonly SheetTab[], made: { inverse: readonly SheetOp[]; sorts: Sorts; title?: [string, string] }): CardChange | null {
  const { inverse, sorts, title } = made;
  if (cost(inverse, sorts, after) > OWN_COST) return null;
  const reached = inverse.length ? apply(after, inverse, ANYONE, 0) : { ok: true as const, tabs: after };
  if (!reached.ok) return null;
  const tabs: CardChange["tabs"] = {};
  for (const was of before) {
    const now = reached.tabs.find((tab) => tab.id === was.id);
    if (!now) return null;
    const change: TabChange = { cells: {}, styles: {}, formats: {}, widths: {}, frozen: {}, from: {} };
    for (const field of FIELDS) {
      const pairs = change[field] as Pairs<unknown>;
      differences(was, now, field, (at, from, to) => { pairs[at] = [from ?? null, to ?? null]; });
    }
    if (sorts[was.id]) {
      change.sorts = sorts[was.id];
      const rows = rowsOf(change);
      for (const tab of [was, now]) for (const [at, cell] of Object.entries(tab.cells)) if (cell.v !== "" && rows.has(rowOf(at))) change.cells[at] ??= [cell.v, cell.v];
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
export function joinChanges(first: CardChange, next: { before: readonly SheetTab[]; after: readonly SheetTab[]; inverse: readonly SheetOp[]; sorts: Sorts; title?: [string, string] }): CardChange | null {
  const inverse = [...next.inverse, ...first.inverse], sorts: Record<string, number> = { ...next.sorts };
  for (const [id, tab] of Object.entries(first.tabs)) if (tab.sorts) sorts[id] = (sorts[id] ?? 0) + tab.sorts;
  if (!inverse.length && !Object.keys(sorts).length) return joinValues(first, next);
  if (cost(inverse, sorts, next.after) > JOINED_COST) return null;
  const back = undoCard(next.before, first, { author: ANYONE, seq: 0, last: Infinity });
  if (!back.ok || back.skipped > 0) return null;
  return cardChange(back.tabs, next.after, { inverse, sorts, title: joinTitles(first.title, next.title) });
}

const joinTitles = (first?: [string, string], next?: [string, string]): [string, string] | undefined =>
  (first || next ? [(first ?? next!)[0], (next ?? first!)[1]] : undefined);

/** `joinChanges` when neither moved anything: the addresses are the same, so only what the two changed is read. */
function joinValues(first: CardChange, next: { before: readonly SheetTab[]; after: readonly SheetTab[]; title?: [string, string] }): CardChange | null {
  const change = cardChange(next.before, next.after, { inverse: [], sorts: {} });
  if (!change) return null;
  const tabs = { ...first.tabs };
  for (const [id, later] of Object.entries(change.tabs)) {
    const earlier = tabs[id];
    if (!earlier) { tabs[id] = later; continue; }
    // The value before both is the first change's, with the change that it came from.
    for (const [at, from] of Object.entries(later.from)) if (!earlier.cells[at]) earlier.from[at] = from;
    for (const field of FIELDS) {
      // A change kept by an earlier version may not have every field.
      const pairs = (earlier[field] ??= {}) as Pairs<unknown>;
      for (const [at, [was, left]] of Object.entries(later[field] as Pairs<unknown>)) {
        const start = pairs[at] ? pairs[at][0] : was;
        if (key(start) !== key(left)) pairs[at] = [start, left];
        else {
          delete pairs[at];
          if (field === "cells") delete earlier.from[at];
        }
      }
    }
  }
  const title = joinTitles(first.title, next.title);
  return { inverse: [], tabs, names: {}, ...(title && title[0] !== title[1] ? { title } : {}) };
}

export type CardUndone =
  | { ok: true; tabs: SheetTab[]; restored: number; skipped: number; pruned: number }
  /** Rows, columns or tabs that this change made, removed or sorted were used since. */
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
  const shaped = change.inverse.length > 0;
  const reached = shaped ? apply(tabs, change.inverse, author, seq) : { ok: true as const, tabs: tabs as SheetTab[], pruned: 0 };
  if (!reached.ok) return { ok: false };
  const ops: SheetOp[] = [], back = new Set<string>();
  let restored = change.inverse.length, skipped = 0;
  for (const [id, pairs] of Object.entries(change.tabs)) {
    const was = tabs.find((tab) => tab.id === id), now = reached.tabs.find((tab) => tab.id === id);
    const moved = !now || (was?.moved ?? 0) > last;
    // A sort moved whole rows. With one of their cells changed since, taking back the rest would mix two rows.
    if (pairs.sorts) {
      const rows = rowsOf(pairs);
      if (moved || (["cells", "styles"] as const).some((field) => Object.entries(pairs[field] as Pairs<unknown>).some(([at, [, left]]) => key(valueAt(now, field, at)) !== key(left)))
        || Object.entries(now.cells).some(([at, cell]) => cell.v !== "" && !pairs.cells[at] && rows.has(rowOf(at)))) return { ok: false };
    }
    for (const field of FIELDS) {
      const earlier: Record<string, unknown> = {};
      for (const [at, [before, left]] of Object.entries((pairs[field] ?? {}) as Pairs<unknown>)) {
        if (moved || key(valueAt(now, field, at)) !== key(left)) skipped++;
        else if (pairs.sorts && key(before) === key(left)) back.add(`${id}!${at}`);
        else earlier[at] = before;
      }
      const entries = Object.entries(earlier);
      if (!entries.length) continue;
      restored += entries.length;
      if (field === "cells") for (const [at] of entries) back.add(`${id}!${at}`);
      if (field === "cells") ops.push({ op: "set", tab: id, cells: Object.fromEntries(entries.map(([at, v]) => [at, (v ?? "") as string])) });
      else if (field === "styles") ops.push({ op: "style", tab: id, cells: earlier as Record<string, SheetStyle | null> });
      else if (field === "formats") for (const [columns, format] of entries) ops.push({ op: "format", tab: id, columns, format: format as SheetFormat | null });
      else if (field === "frozen") ops.push({ op: "freeze", tab: id, ...Object.fromEntries(entries.map(([side, n]) => [side, n ?? 0])) });
      else for (const [column, width] of entries) ops.push({ op: "width", tab: id, column, width: width as number | null });
    }
  }
  const done = apply(reached.tabs, ops, author, seq, shaped);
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
