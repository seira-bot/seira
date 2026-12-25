import { useEffect, useState } from "react";

import type { SheetOp, SheetState, SheetSummary } from "../../shared/sheet";
import type { ServerFrame } from "../../shared/wire";
import { openSheet } from "@/lib/sheet-open";
import { listenLiveFrames } from "@/lib/live-events";
import { api, ApiError } from "@/state/api";

export type SheetView =
  | { status: "loading" | "failed" | "gone"; sheet: null }
  | { status: "ready"; sheet: SheetState };

/** Makes an empty sheet in the conversation and shows it beside the chat. */
export async function createAndOpenSheet(threadId: string, title?: string): Promise<SheetState> {
  const sheet = await api<SheetState>("/api/sheets", { method: "POST", body: JSON.stringify({ threadId, ...(title ? { title } : {}) }) });
  openSheet(threadId, sheet.id);
  return sheet;
}

/** Why a file can't be opened as a sheet. */
export type SheetFileProblem = "file_unreadable" | "file_too_big" | "file_old_or_locked" | "sheet_not_empty" | "failed";

/** Fills an empty sheet with an Excel or CSV file. Answers what is wrong, or null when it worked. */
export async function openFileInSheet(sheetId: string, file: File): Promise<SheetFileProblem | null> {
  try {
    await api(`/api/sheets/${encodeURIComponent(sheetId)}/import?name=${encodeURIComponent(file.name)}`, { method: "POST", headers: { "content-type": "application/octet-stream" }, body: file });
    return null;
  } catch (error) {
    const code = error instanceof ApiError ? error.body?.code : undefined;
    return code === "file_unreadable" || code === "file_too_big" || code === "file_old_or_locked" || code === "sheet_not_empty" ? code : "failed";
  }
}

export function listSheets(threadId: string): Promise<SheetSummary[]> {
  return api<{ sheets: SheetSummary[] }>(`/api/sheets?threadId=${encodeURIComponent(threadId)}`).then((body) => body.sheets ?? []);
}

export function recentSheets(): Promise<SheetSummary[]> {
  return api<{ sheets: SheetSummary[] }>("/api/sheets?recent=1").then((body) => body.sheets ?? []);
}

/** Saves a batch of ops. A refusal because someone else changed a cell answers with the newer sheet instead. */
export type SheetSaved =
  /** `undo`: the ops that take this save back, or null when it can't be taken back. */
  | { sheet: SheetState; refused: null; undo: SheetOp[] | null }
  | { sheet: SheetState; refused: { id?: string; code: string }[] };

export async function writeSheet(sheetId: string, seq: number, ops: readonly unknown[], title?: string): Promise<SheetSaved> {
  try {
    const { addedTabs: _added, undo, ...sheet } = await api<SheetState & { addedTabs?: string[]; undo?: SheetOp[] | null }>(`/api/sheets/${encodeURIComponent(sheetId)}/write`, {
      method: "POST", body: JSON.stringify({ seq, ops, undo: true, ...(title !== undefined ? { title } : {}) }),
    });
    return { sheet, refused: null, undo: undo ?? null };
  } catch (error) {
    const body = error instanceof ApiError && error.status === 409 ? error.body : undefined;
    const newer = body?.sheet as SheetState | undefined;
    if (newer) return { sheet: newer, refused: Array.isArray(body?.refused) ? (body.refused as { id?: string; code: string }[]) : [] };
    throw error;
  }
}

/** Takes a bot's change back. What someone changed since stays, and is counted in `skipped`. */
export function undoSheetWrite(writeId: string): Promise<{ restored: number; skipped: number }> {
  return api(`/api/sheets/writes/${encodeURIComponent(writeId)}/undo`, { method: "POST" });
}

const concerns = (frame: ServerFrame, sheetId: string) => (frame.kind === "sheet.changed" || frame.kind === "sheet.deleted") && frame.sheetId === sheetId;

/** One sheet, loaded again whenever another window or a bot changes it. `replace` puts in the answer of a save. */
export function useSheet(sheetId: string): { view: SheetView; replace(sheet: SheetState): void; reload(): void } {
  const [view, setView] = useState<SheetView>({ status: "loading", sheet: null });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    let seq = -1;
    const load = () => {
      api<SheetState>(`/api/sheets/${encodeURIComponent(sheetId)}`).then((sheet) => {
        if (!alive || sheet.seq < seq) return;
        seq = sheet.seq;
        setView({ status: "ready", sheet });
      }, (error: unknown) => {
        if (alive) setView({ status: error instanceof ApiError && error.status === 404 ? "gone" : "failed", sheet: null });
      });
    };
    load();
    const stop = listenLiveFrames({
      onFrame: (frame) => {
        if (!concerns(frame, sheetId)) return;
        if (frame.kind === "sheet.deleted") return void setView({ status: "gone", sheet: null });
        if (frame.kind === "sheet.changed" && frame.sheetSeq > seq) load();
      },
      onMissedFrames: load,
    });
    setView((current) => (current.status === "ready" && current.sheet.id === sheetId ? current : { status: "loading", sheet: null }));
    return () => { alive = false; stop(); };
  }, [sheetId, attempt]);
  return {
    view,
    replace: (sheet) => setView((current) => (current.status === "ready" && current.sheet.seq > sheet.seq ? current : { status: "ready", sheet })),
    reload: () => setAttempt((count) => count + 1),
  };
}

/** The sheets of a conversation, newest first, read again when one is made, changed or deleted. */
export function useThreadSheets(threadId: string | undefined, enabled: boolean): readonly SheetSummary[] {
  const [sheets, setSheets] = useState<readonly SheetSummary[]>([]);
  useEffect(() => {
    if (!enabled || !threadId) return void setSheets([]);
    let alive = true;
    const read = () => { listSheets(threadId).then((list) => { if (alive) setSheets([...list].sort((a, b) => b.updatedAt - a.updatedAt)); }, () => undefined); };
    read();
    const stop = listenLiveFrames({ onFrame: (frame) => { if ((frame.kind === "sheet.changed" || frame.kind === "sheet.deleted") && frame.threadId === threadId) read(); } });
    return () => { alive = false; stop(); };
  }, [threadId, enabled]);
  return sheets;
}
