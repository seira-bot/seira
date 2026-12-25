import { useCallback, useRef, useState } from "react";

import { cellAddress, parseCellAddress, type SheetOp, type SheetState, type SheetStyle, type SheetTab } from "../../../shared/sheet";
import { writeSheet } from "@/state/sheets";

export type SheetNote = "conflict" | "refused" | "failed" | "undo" | null;

/** A change this person can take back: the ops for it, the sheet's change number they were made at, and what the change
 * left in the places that they write over. `moved`: it moved cells to other addresses. */
interface Step { ops: SheetOp[]; base: number; left: Record<string, string>; moved: boolean }
const MOVES = new Set<SheetOp["op"]>(["insert_rows", "delete_rows", "insert_columns", "delete_columns", "add_tab", "delete_tab"]);
/** Whether the ops move cells to other addresses, so that steps from before them fit only once they are taken back. */
const moves = (ops: readonly SheetOp[]) => ops.some((op) => MOVES.has(op.op) || op.op === "sort");
const lookOf = (style: SheetStyle | undefined) => `${style?.bold ?? ""}|${style?.fill ?? ""}|${style?.align ?? ""}`;
/** One text for all that a tab holds, whatever order its cells are kept in. */
const contentOf = (tab: SheetTab): string => {
  let a = 0, b = 0, n = 0;
  const add = (text: string) => {
    let hash = 0x811c9dc5, other = 0;
    for (let i = 0; i < text.length; i++) {
      hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
      other = (Math.imul(other, 31) + text.charCodeAt(i)) | 0;
    }
    a = (a + (hash >>> 0)) % 0x1fffffffffffff;
    b = (b + (other >>> 0)) % 0x1fffffffffffff;
    n++;
  };
  for (const [address, cell] of Object.entries(tab.cells)) if (cell.v !== "") add(`${address}=${cell.v}`);
  for (const [address, style] of Object.entries(tab.styles ?? {})) add(`${address}~${lookOf(style)}`);
  return `${n}:${a}:${b}`;
};
/** What the places that `ops` write over hold in `sheet`. */
const leftIn = (ops: readonly SheetOp[], sheet: SheetState): Record<string, string> => {
  const left: Record<string, string> = {};
  for (const op of ops) {
    const tab = "tab" in op ? sheet.tabs.find((one) => one.id === op.tab) : undefined;
    if (!tab) continue;
    if (MOVES.has(op.op)) left[tab.id] ??= contentOf(tab);
    else if (op.op === "set") for (const address of cellsOf(op)) left[`${tab.id}!${address}`] = tab.cells[address]?.v ?? "";
    else if (op.op === "style" && "cells" in op) for (const address of Object.keys(op.cells)) left[`${tab.id}~${address}`] = lookOf(tab.styles?.[address]);
    else if (op.op === "freeze") left[`${tab.id}|frozen`] = `${tab.frozen?.rows ?? 0}|${tab.frozen?.columns ?? 0}`;
    else if (op.op === "width") left[`${tab.id}|${op.column}`] = String(tab.widths?.[op.column] ?? "");
  }
  return left;
};
type Kind = "edit" | "undo" | "redo";
const STEPS_KEPT = 100, SHAPES_KEPT = 400;

const cellsOf = (op: SheetOp): string[] => {
  if (op.op !== "set") return [];
  if ("cells" in op) return Object.keys(op.cells);
  const at = parseCellAddress(op.at);
  return at ? op.values.flatMap((row, r) => row.map((_, c) => cellAddress({ row: at.row + r, col: at.col + c }))) : [];
};

/** Whether something this window did not write changed the cells or tabs a step touches, since the step was made. The
 * server guards against other writers; this also covers the same person in another window, and a change that this person
 * wrote over later and then took back. `shapes`: the changes that renamed, formatted or moved each tab. */
export function stepIsStale(step: Step, sheet: SheetState, own: ReadonlySet<number>, shapes: ReadonlyMap<string, readonly number[]>): boolean {
  const foreign = (seq: number) => seq > step.base && !own.has(seq);
  const now = leftIn(step.ops, sheet);
  if (Object.entries(step.left).some(([place, was]) => now[place] !== was)) return true;
  return step.ops.some((op) => {
    const tab = "tab" in op ? sheet.tabs.find((one) => one.id === op.tab) : undefined;
    return Boolean(tab && (foreign(tab.seq) || shapes.get(tab.id)?.some(foreign) || cellsOf(op).some((address) => foreign(tab.cells[address]?.seq ?? 0))));
  });
}

/** Edits one sheet. Each change goes out at once, one write in flight at a time, each from the newest sheet; a cell typed
 * into keeps the change number it was opened at, so the server refuses it when someone else changed that cell meanwhile.
 * Typed values show at once while their write is out. Undo and Redo cover this person's own changes in this window. */
export function useSheetEditor(sheet: SheetState | null, replace: (sheet: SheetState) => void) {
  const latest = useRef(sheet);
  const undos = useRef<Step[]>([]);
  const redos = useRef<Step[]>([]);
  const own = useRef(new Set<number>());
  const shapes = useRef(new Map<string, number[]>());
  if (sheet && latest.current && sheet.id !== latest.current.id) {
    undos.current = [];
    redos.current = [];
    own.current = new Set();
    shapes.current = new Map();
    latest.current = null;
  }
  const see = (next: SheetState) => {
    for (const tab of next.tabs) {
      const seen = shapes.current.get(tab.id) ?? [];
      if (seen.at(-1) !== tab.seq) shapes.current.set(tab.id, [...seen, tab.seq].slice(-SHAPES_KEPT));
    }
    latest.current = next;
  };
  if (sheet && (!latest.current || sheet.seq > latest.current.seq)) see(sheet);
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const pending = useRef(new Map<string, { v: string; job: number }>());
  const jobs = useRef(0);
  const [version, setVersion] = useState(0);
  const [saving, setSaving] = useState(0);
  const [note, setNote] = useState<SheetNote>(null);

  const run = useCallback((kind: Kind, job: number, take: () => { ops: readonly SheetOp[]; base?: number; title?: string; left?: Step["left"]; moved?: boolean } | null): Promise<boolean> => {
    const work = chain.current.then(async (): Promise<boolean> => {
      const current = latest.current;
      const change = current && take();
      if (!current || !change) return false;
      setSaving((count) => count + 1);
      try {
        const saved = await writeSheet(current.id, Math.min(current.seq, change.base ?? current.seq), change.ops, change.title);
        see(saved.sheet);
        if (!saved.refused) {
          own.current.add(saved.sheet.seq);
          // Changes that this window never saw came first, and this write may hide that one of them moved cells.
          if (saved.sheet.seq > current.seq + 1) undos.current = redos.current = [];
        }
        replace(saved.sheet);
        if (saved.refused) {
          const conflict = saved.refused.some((one) => one.code === "sheet_changed" || one.code === "bad_seq");
          if (kind !== "edit" && change.moved) (kind === "undo" ? undos : redos).current = [];
          setNote(kind === "edit" ? (conflict ? "conflict" : "refused") : "undo");
          return false;
        }
        const back = saved.undo && saved.undo.length > 0 ? { ops: saved.undo, base: saved.sheet.seq, left: leftIn(saved.undo, saved.sheet), moved: change.moved ?? moves(change.ops) } : null;
        if (kind === "undo") {
          if (back) redos.current.push(back);
        } else {
          if (back) undos.current = [...undos.current, back].slice(-STEPS_KEPT);
          // A change that can't be taken back also blocks the ones before it: they no longer fit the sheet.
          else if (!saved.undo) undos.current = [];
          if (kind === "edit" && change.ops.length > 0) redos.current = [];
        }
        setNote((was) => (was === "failed" || was === "undo" ? null : was));
        return true;
      } catch {
        if (kind !== "edit") (kind === "undo" ? undos : redos).current.push({ ops: [...change.ops], base: change.base!, left: change.left ?? {}, moved: change.moved === true });
        setNote("failed");
        return false;
      } finally {
        for (const [key, entry] of pending.current) if (entry.job === job) pending.current.delete(key);
        setSaving((count) => count - 1);
        setVersion((n) => n + 1);
      }
    });
    chain.current = work.catch(() => undefined);
    return work;
  }, [replace]);

  const send = useCallback((ops: readonly SheetOp[], options: { base?: number; title?: string } = {}): Promise<boolean> => {
    const job = ++jobs.current;
    for (const op of ops) {
      if (op.op !== "set") continue;
      const values = "cells" in op ? Object.values(op.cells) : op.values.flat();
      cellsOf(op).forEach((address, i) => pending.current.set(`${op.tab}!${address}`, { v: String(values[i] ?? ""), job }));
    }
    setVersion((n) => n + 1);
    return run("edit", job, () => ({ ops, ...options }));
  }, [run]);

  const step = useCallback((kind: "undo" | "redo") => {
    void run(kind, ++jobs.current, () => {
      const next = (kind === "undo" ? undos : redos).current.pop();
      if (!next) return null;
      if (!stepIsStale(next, latest.current!, own.current, shapes.current)) return next;
      // The steps before one that moved cells have addresses that fit only once it is taken back.
      if (next.moved) (kind === "undo" ? undos : redos).current = [];
      setNote("undo");
      setVersion((n) => n + 1);
      return null;
    });
  }, [run]);
  const undo = useCallback(() => step("undo"), [step]);
  const redo = useCallback(() => step("redo"), [step]);

  return {
    send,
    /** Takes back this person's last change in this window; `redo` makes it again. */
    undo,
    redo,
    canUndo: undos.current.length > 0,
    canRedo: redos.current.length > 0,
    /** Undo would bring back a deleted row, column or tab. */
    undoesDelete: undos.current.at(-1)?.ops.some((op) => op.op === "insert_rows" || op.op === "insert_columns" || op.op === "add_tab") ?? false,
    /** What a cell shows while its write is out: the typed text, or undefined. */
    pendingValue: (tabId: string, address: string): string | undefined => pending.current.get(`${tabId}!${address}`)?.v,
    /** Goes up when a typed value starts or stops waiting, so computed values are made again. */
    version,
    saving: saving > 0,
    note,
    clearNote: () => setNote(null),
  };
}

export type SheetEditor = ReturnType<typeof useSheetEditor>;
