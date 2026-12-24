import { useCallback, useRef, useState } from "react";

import { cellAddress, parseCellAddress, type SheetOp, type SheetState } from "../../../shared/sheet";
import { writeSheet } from "@/state/sheets";

export type SheetNote = "conflict" | "refused" | "failed" | "undo" | null;

/** A change this person can take back: the ops for it, and the sheet's change number they were made at. */
interface Step { ops: SheetOp[]; base: number; looks: Record<string, string> }
/** How the cells look that `ops` would style, by tab and address. A style has no change number, so its value tells. */
const looksOf = (ops: readonly SheetOp[], sheet: SheetState): Record<string, string> => Object.fromEntries(ops.flatMap((op) => {
  if (op.op !== "style" || !("cells" in op)) return [];
  const styles = sheet.tabs.find((one) => one.id === op.tab)?.styles;
  return Object.keys(op.cells).map((address) => {
    const { bold, fill, align } = styles?.[address] ?? {};
    return [`${op.tab}!${address}`, `${bold ?? ""}|${fill ?? ""}|${align ?? ""}`];
  });
}));
type Kind = "edit" | "undo" | "redo";
const STEPS_KEPT = 100;

const cellsOf = (op: SheetOp): string[] => {
  if (op.op !== "set") return [];
  if ("cells" in op) return Object.keys(op.cells);
  const at = parseCellAddress(op.at);
  return at ? op.values.flatMap((row, r) => row.map((_, c) => cellAddress({ row: at.row + r, col: at.col + c }))) : [];
};

/** Whether something this window did not write changed the cells or tabs a step touches, since the step was made. The
 * server guards against other writers; this also covers the same person in another window. */
export function stepIsStale(step: Step, sheet: SheetState, own: ReadonlySet<number>): boolean {
  const foreign = (seq: number) => seq > step.base && !own.has(seq);
  const looks = looksOf(step.ops, sheet);
  if (Object.entries(step.looks).some(([key, look]) => looks[key] !== undefined && looks[key] !== look)) return true;
  return step.ops.some((op) => {
    const tab = "tab" in op ? sheet.tabs.find((one) => one.id === op.tab) : undefined;
    return Boolean(tab && (foreign(tab.seq) || cellsOf(op).some((address) => foreign(tab.cells[address]?.seq ?? 0))));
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
  if (sheet && latest.current && sheet.id !== latest.current.id) {
    undos.current = [];
    redos.current = [];
    own.current = new Set();
  }
  if (sheet && (!latest.current || sheet.seq >= latest.current.seq || sheet.id !== latest.current.id)) latest.current = sheet;
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const pending = useRef(new Map<string, { v: string; job: number }>());
  const jobs = useRef(0);
  const [version, setVersion] = useState(0);
  const [saving, setSaving] = useState(0);
  const [note, setNote] = useState<SheetNote>(null);

  const run = useCallback((kind: Kind, job: number, take: () => { ops: readonly SheetOp[]; base?: number; title?: string; looks?: Step["looks"] } | null): Promise<boolean> => {
    const work = chain.current.then(async (): Promise<boolean> => {
      const current = latest.current;
      const change = current && take();
      if (!current || !change) return false;
      setSaving((count) => count + 1);
      try {
        const saved = await writeSheet(current.id, Math.min(current.seq, change.base ?? current.seq), change.ops, change.title);
        latest.current = saved.sheet;
        if (!saved.refused) own.current.add(saved.sheet.seq);
        replace(saved.sheet);
        if (saved.refused) {
          const conflict = saved.refused.some((one) => one.code === "sheet_changed" || one.code === "bad_seq");
          setNote(kind === "edit" ? (conflict ? "conflict" : "refused") : "undo");
          return false;
        }
        const back = saved.undo && saved.undo.length > 0 ? { ops: saved.undo, base: saved.sheet.seq, looks: looksOf(saved.undo, saved.sheet) } : null;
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
        if (kind !== "edit") (kind === "undo" ? undos : redos).current.push({ ops: [...change.ops], base: change.base!, looks: change.looks ?? {} });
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
      if (!stepIsStale(next, latest.current!, own.current)) return next;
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
