import { useCallback, useRef, useState } from "react";

import { cellAddress, parseCellAddress, type SheetOp, type SheetState } from "../../../shared/sheet";
import { writeSheet } from "@/state/sheets";

export type SheetNote = "conflict" | "refused" | "failed" | null;

/** Edits one sheet. Each change goes out at once, one write in flight at a time, each from the newest sheet; a cell typed
 * into keeps the change number it was opened at, so the server refuses it when someone else changed that cell meanwhile.
 * Typed values show at once while their write is out. */
export function useSheetEditor(sheet: SheetState | null, replace: (sheet: SheetState) => void) {
  const latest = useRef(sheet);
  if (sheet && (!latest.current || sheet.seq >= latest.current.seq || sheet.id !== latest.current.id)) latest.current = sheet;
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const pending = useRef(new Map<string, { v: string; job: number }>());
  const jobs = useRef(0);
  const [version, setVersion] = useState(0);
  const [saving, setSaving] = useState(0);
  const [note, setNote] = useState<SheetNote>(null);

  const send = useCallback((ops: readonly SheetOp[], options: { base?: number; title?: string } = {}): Promise<boolean> => {
    const job = ++jobs.current;
    for (const op of ops) {
      if (op.op !== "set") continue;
      const at = parseCellAddress(op.at);
      if (!at) continue;
      op.values.forEach((row, r) => row.forEach((value, c) => {
        pending.current.set(`${op.tab}!${cellAddress({ row: at.row + r, col: at.col + c })}`, { v: String(value ?? ""), job });
      }));
    }
    setVersion((n) => n + 1);
    const run = chain.current.then(async (): Promise<boolean> => {
      const current = latest.current;
      if (!current) return false;
      setSaving((count) => count + 1);
      try {
        const saved = await writeSheet(current.id, Math.min(current.seq, options.base ?? current.seq), ops, options.title);
        latest.current = saved.sheet;
        replace(saved.sheet);
        if (saved.refused) {
          setNote(saved.refused.some((one) => one.code === "sheet_changed" || one.code === "bad_seq") ? "conflict" : "refused");
          return false;
        }
        setNote((was) => (was === "failed" ? null : was));
        return true;
      } catch {
        setNote("failed");
        return false;
      } finally {
        for (const [key, entry] of pending.current) if (entry.job === job) pending.current.delete(key);
        setSaving((count) => count - 1);
        setVersion((n) => n + 1);
      }
    });
    chain.current = run.catch(() => undefined);
    return run;
  }, [replace]);

  return {
    send,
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
