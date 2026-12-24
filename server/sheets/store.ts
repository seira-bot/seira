import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { filledCount, SHEET_LIMITS as L, SHEET_TAB_ID_PATTERN, type SheetAuthor, type SheetOp, type SheetState, type SheetSummary, type SheetTab } from "../../shared/sheet.ts";
import { applySheetOps, type Refusal } from "./ops.ts";
import { cardChange, joinChanges, undoCard, type CardChange } from "./card-undo.ts";
import { SheetImportError, type ImportedTab } from "./import.ts";
import { undoOps } from "./undo.ts";

// Sheets live beside documents, in documents.db, so a backup, a move and a team export carry them with no list of their own.
const SCHEMA = `
CREATE TABLE IF NOT EXISTS sheets (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  title TEXT NOT NULL,
  seq INTEGER NOT NULL,
  next_t INTEGER NOT NULL,
  tab_count INTEGER NOT NULL,
  tabs TEXT NOT NULL,
  creator TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  title_seq INTEGER NOT NULL DEFAULT 0,
  title_by TEXT NOT NULL DEFAULT 'null',
  writers TEXT NOT NULL DEFAULT '[]',
  cleared_floor INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS sheets_thread ON sheets(thread_id, created_at);
CREATE INDEX IF NOT EXISTS sheets_updated ON sheets(updated_at);
CREATE TABLE IF NOT EXISTS sheet_writes (
  write_id TEXT PRIMARY KEY,
  sheet_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  change TEXT NOT NULL,
  undone INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS sheet_writes_sheet ON sheet_writes(sheet_id, seq);
`;

export type SheetWrite =
  | { ok: true; state: SheetState; seen: number | null; cells: number; shape: number; addedTabs: string[]; undo: SheetOp[] | null; made: SheetMade }
  | { ok: false; code: "sheet_not_found" } | { ok: false; code: "refused"; refused: Refusal[] };

/** What a write did, for `keep`. */
export interface SheetMade { before: SheetTab[]; inverse: SheetOp[]; sorts: Record<string, number>; title?: [was: string, left: string] }
export type SheetUndone =
  | { ok: true; state: SheetState; restored: number; skipped: number }
  | { ok: false; code: "sheet_not_found" | "already_undone" | "sheet_changed" };

/** Changes of bots one sheet keeps for Undo: the newest this many, and no more than this many characters together. */
const KEPT_WRITES = 50, KEPT_CHARS = 8_000_000;
type Writer = [number, SheetAuthor["kind"], string];
const WRITERS_KEPT = 200;
const same = (a: SheetAuthor, b: SheetAuthor) => a.kind === b.kind && a.id === b.id;
const refuse = (refusal: Refusal): SheetWrite => ({ ok: false, code: "refused", refused: [refusal] });

/** Sheets, a table of the documents file. Every write is one transaction, so a sheet is never half changed. */
export function openSheetStore(dataDir: string, options: { now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  const file = dataDir === ":memory:" ? ":memory:" : join(dataDir, "documents.db");
  if (file !== ":memory:") {
    mkdirSync(dirname(file), { recursive: true });
    closeSync(openSync(file, "a", 0o600));
    chmodSync(file, 0o600);
  }
  const db = new DatabaseSync(file);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA synchronous = NORMAL");
  db.exec("PRAGMA busy_timeout = 5000");
  db.exec(SCHEMA);
  const sheetColumns = db.prepare("PRAGMA table_info(sheets)").all() as Array<{ name: string }>;
  if (!sheetColumns.some((column) => column.name === "cleared_floor")) db.exec("ALTER TABLE sheets ADD COLUMN cleared_floor INTEGER NOT NULL DEFAULT 0");
  const columns = "id, thread_id, title, seq, tab_count, creator, created_at, updated_at";
  const q = {
    get: db.prepare("SELECT * FROM sheets WHERE id = ?"),
    byThread: db.prepare(`SELECT ${columns} FROM sheets WHERE thread_id = ? ORDER BY created_at, id`),
    count: db.prepare("SELECT COUNT(*) AS n FROM sheets WHERE thread_id = ?"),
    recent: db.prepare(`SELECT ${columns} FROM sheets ORDER BY updated_at DESC, id LIMIT ?`),
    insert: db.prepare("INSERT INTO sheets (id, thread_id, title, seq, next_t, tab_count, tabs, creator, created_at, updated_at) VALUES (?, ?, ?, 0, 2, 1, ?, ?, ?, ?)"),
    update: db.prepare("UPDATE sheets SET title = ?, title_seq = ?, title_by = ?, seq = ?, next_t = ?, tab_count = ?, tabs = ?, writers = ?, cleared_floor = ?, updated_at = ? WHERE id = ? AND seq = ?"),
    remove: db.prepare("DELETE FROM sheets WHERE id = ?"),
    putWrite: db.prepare("INSERT OR REPLACE INTO sheet_writes (write_id, sheet_id, seq, change) VALUES (?, ?, ?, ?)"),
    getWrite: db.prepare("SELECT * FROM sheet_writes WHERE write_id = ?"),
    writeSizes: db.prepare("SELECT write_id, length(change) AS chars FROM sheet_writes WHERE sheet_id = ? ORDER BY seq DESC"),
    dropWrite: db.prepare("DELETE FROM sheet_writes WHERE write_id = ?"),
    markUndone: db.prepare("UPDATE sheet_writes SET undone = 1, change = '' WHERE write_id = ?"),
    removeWrites: db.prepare("DELETE FROM sheet_writes WHERE sheet_id = ?"),
    dropThreadWrites: db.prepare("DELETE FROM sheet_writes WHERE sheet_id IN (SELECT id FROM sheets WHERE thread_id = ?)"),
    dropThread: db.prepare("DELETE FROM sheets WHERE thread_id = ?"),
  };

  const summaryOf = (row: Record<string, unknown>): SheetSummary => ({
    id: row.id as string, threadId: row.thread_id as string, title: row.title as string, seq: row.seq as number, tabCount: row.tab_count as number,
    createdBy: JSON.parse(row.creator as string) as SheetAuthor, createdAt: row.created_at as number, updatedAt: row.updated_at as number,
  });
  const stateOf = (row: Record<string, unknown>): SheetState => ({ ...summaryOf(row), tabs: JSON.parse(row.tabs as string) as SheetTab[] });
  const transaction = <T>(run: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    try {
      const result = run();
      db.exec("COMMIT");
      return result;
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  };
  const title = (value: string) => value.replace(/\s+/g, " ").trim().slice(0, L.title) || "Untitled sheet";

  return {
    get(id: string): SheetState | null {
      const row = q.get.get(id) as Record<string, unknown> | undefined;
      return row ? stateOf(row) : null;
    },
    summary(id: string): SheetSummary | null {
      const row = q.get.get(id) as Record<string, unknown> | undefined;
      return row ? summaryOf(row) : null;
    },
    list(threadId: string): SheetSummary[] {
      return q.byThread.all(threadId).map((row) => summaryOf(row as Record<string, unknown>));
    },
    recent(limit: number): SheetSummary[] {
      return q.recent.all(limit).map((row) => summaryOf(row as Record<string, unknown>));
    },
    /** Null when the conversation already has as many sheets as it may. */
    create(input: { threadId: string; title: string; creator: SheetAuthor }): SheetState | null {
      return transaction(() => {
        if ((q.count.get(input.threadId) as { n: number }).n >= L.perThread) return null;
        const id = `sht_${randomBytes(10).toString("hex").slice(0, 16)}`, at = now();
        const first: SheetTab = { id: "t1", name: "Sheet1", rows: 100, columns: 26, cells: {}, seq: 0, by: input.creator };
        q.insert.run(id, input.threadId, title(input.title), JSON.stringify([first]), JSON.stringify(input.creator), at, at);
        return stateOf(q.get.get(id) as Record<string, unknown>);
      });
    },
    /** Puts the tabs of a file in a sheet that holds nothing yet, and names a sheet with no title of its own. Null when
     * the sheet is gone, false when it holds something. */
    fill(id: string, input: { tabs: readonly ImportedTab[]; title: string; author: SheetAuthor }): SheetState | false | null {
      return transaction(() => {
        const row = q.get.get(id) as Record<string, unknown> | undefined;
        if (!row) return null;
        if ((JSON.parse(row.tabs as string) as SheetTab[]).some((tab) => filledCount(tab) > 0)) return false;
        const current = row.seq as number, seq = current + 1, author = JSON.stringify(input.author);
        let nextT = row.next_t as number;
        const tabs: SheetTab[] = input.tabs.map(({ cells, ...tab }) => ({
          id: `t${(nextT++).toString(36)}`, ...tab, seq, by: input.author, moved: seq,
          cells: Object.fromEntries(Object.entries(cells).map(([address, v]) => [address, { v, seq, by: input.author }])),
        }));
        const text = JSON.stringify(tabs);
        if (text.length > L.bytes) throw new SheetImportError("file_too_big");
        const named = row.title === title("") && title(input.title) !== title("");
        const writers = JSON.parse(row.writers as string) as Writer[];
        q.update.run(
          named ? title(input.title) : (row.title as string), named ? seq : (row.title_seq as number), named ? author : (row.title_by as string),
          seq, nextT, tabs.length, text, JSON.stringify([...writers, [seq, input.author.kind, input.author.id]].slice(-WRITERS_KEPT)), row.cleared_floor as number, now(), id, current,
        );
        return stateOf(q.get.get(id) as Record<string, unknown>);
      });
    },
    /** Applies a batch of ops, and a new title, as one change. With `undo`, the answer has the ops that take the batch back
     * (not the title), or null when they would not fit in one write. */
    write(id: string, input: { ops: readonly unknown[]; author: SheetAuthor; base: number | null; title?: string; undo?: boolean; cellsPerWrite?: number }): SheetWrite {
      return transaction(() => {
        const row = q.get.get(id) as Record<string, unknown> | undefined;
        if (!row) return { ok: false, code: "sheet_not_found" } as const;
        const current = row.seq as number, seq = current + 1;
        // Security: a base above the sheet's own change would make every cell look already read.
        const base = input.base ?? -1;
        if (base > current) return refuse({ index: -1, code: "bad_seq", message: `seq ${base} is newer than the sheet (${current}). Read it again.` });
        // Security: a cleared cell newer than this base may have been dropped, so nothing would show the write missed it.
        const floor = row.cleared_floor as number;
        if (input.base !== null && input.base < floor) {
          return refuse({ index: -1, code: "bad_seq", message: `seq ${input.base} is older than this sheet still tracks (${floor}). Read it again.` });
        }
        const author = input.author;
        const writers = JSON.parse(row.writers as string) as Writer[];
        const renamed = input.title === undefined ? null : title(input.title);
        const titleBy = JSON.parse(row.title_by as string) as SheetAuthor | null;
        if (renamed !== null && renamed !== row.title && (row.title_seq as number) > base && titleBy && !same(titleBy, author)) {
          return refuse({ index: -1, code: "sheet_changed", message: "Someone else renamed this sheet after your last read. Read it again." });
        }
        let nextT = row.next_t as number;
        // A cleared cell is kept while the writers log reaches back to it, and while it is among the newest L.cleared.
        const keepClearedSince = writers.length >= WRITERS_KEPT ? writers[0]![0] : 0;
        const before = JSON.parse(row.tabs as string) as SheetTab[];
        const hadTab = (tabId: string) => {
          const n = parseInt(tabId.slice(1), 36);
          return SHEET_TAB_ID_PATTERN.test(tabId) && n > 0 && n < (row.next_t as number) && tabId === `t${n.toString(36)}`;
        };
        const applied = applySheetOps(before, input.ops, {
          author, seq, base, current, newTabId: () => `t${(nextT++).toString(36)}`, keepClearedSince, hadTab,
          ...(input.cellsPerWrite === undefined ? {} : { cellsPerWrite: input.cellsPerWrite }),
        });
        if (!applied.ok) return { ok: false, code: "refused", refused: applied.refused } as const;
        const tabs = JSON.stringify(applied.tabs);
        if (tabs.length > L.bytes) return refuse({ index: -1, code: "too_big", message: "The sheet would be too large. Split it into another sheet." });
        const titleChanged = renamed !== null && renamed !== row.title;
        q.update.run(
          titleChanged ? renamed : (row.title as string), titleChanged ? seq : (row.title_seq as number), titleChanged ? JSON.stringify(author) : (row.title_by as string),
          seq, nextT, applied.tabs.length, tabs, JSON.stringify([...writers, [seq, author.kind, author.id]].slice(-WRITERS_KEPT)), Math.max(floor, applied.pruned), now(), id, current,
        );
        // What the writer has now seen: everything, unless someone else wrote after its base. Then it keeps its base, so
        // its next write is still checked against the change it never read.
        const oldest = writers[0]?.[0] ?? 1;
        const othersWrote = (base + 1 < oldest && current > base) || writers.some(([at, kind, who]) => at > base && (kind !== author.kind || who !== author.id));
        return {
          ok: true, state: stateOf(q.get.get(id) as Record<string, unknown>), seen: input.base === null ? null : othersWrote ? input.base : seq,
          cells: applied.cells, shape: applied.shape + (titleChanged ? 1 : 0), addedTabs: applied.addedTabs,
          undo: input.undo ? undoOps(before, applied.tabs, applied.inverse, { author, seq }) : null,
          made: { before, inverse: applied.inverse, sorts: applied.sorts, ...(titleChanged ? { title: [row.title as string, renamed] as [string, string] } : {}) },
        };
      });
    },
    /** Keeps a write so that a person can take it back later, and answers its id. With `join`, it goes on the write with that
     * id, when nobody else wrote between the two. Null when it can't be kept. */
    keep(state: SheetState, made: SheetMade, join?: string): string | null {
      return transaction(() => {
        let change: CardChange | null;
        if (join === undefined) change = cardChange(made.before, state.tabs, made);
        else {
          const row = q.getWrite.get(join) as Record<string, unknown> | undefined;
          if (!row || row.sheet_id !== state.id || row.undone || row.seq !== state.seq - 1) return null;
          change = joinChanges(JSON.parse(row.change as string) as CardChange, { ...made, after: state.tabs });
        }
        const text = change && JSON.stringify(change);
        if (!text || text.length > KEPT_CHARS) return null;
        const id = join ?? `shw_${randomBytes(12).toString("hex")}`;
        q.putWrite.run(id, state.id, state.seq, text);
        let chars = 0;
        (q.writeSizes.all(state.id) as Array<{ write_id: string; chars: number }>).forEach((one, index) => {
          chars += one.chars;
          if (index >= KEPT_WRITES || chars > KEPT_CHARS) q.dropWrite.run(one.write_id);
        });
        return id;
      });
    },
    /** The sheet a kept write belongs to. */
    writeOf(writeId: string): SheetSummary | null {
      const row = q.getWrite.get(writeId) as Record<string, unknown> | undefined;
      const sheet = row && (q.get.get(row.sheet_id as string) as Record<string, unknown> | undefined);
      return sheet ? summaryOf(sheet) : null;
    },
    /** Takes a kept write back. What someone changed after it stays, and is counted in `skipped`. */
    undoWrite(writeId: string, author: SheetAuthor): SheetUndone {
      return transaction((): SheetUndone => {
        const kept = q.getWrite.get(writeId) as Record<string, unknown> | undefined;
        const row = kept && (q.get.get(kept.sheet_id as string) as Record<string, unknown> | undefined);
        if (!kept || !row) return { ok: false, code: "sheet_not_found" };
        if (kept.undone) return { ok: false, code: "already_undone" };
        const change = JSON.parse(kept.change as string) as CardChange;
        const current = row.seq as number, seq = current + 1;
        const done = undoCard(JSON.parse(row.tabs as string) as SheetTab[], change, { author, seq, last: kept.seq as number });
        const tabs = done.ok ? JSON.stringify(done.tabs) : "";
        if (!done.ok || tabs.length > L.bytes) return { ok: false, code: "sheet_changed" };
        const titleBack = change.title !== undefined && change.title[1] === row.title ? change.title[0] : null;
        const skipped = done.skipped + (change.title && titleBack === null ? 1 : 0), restored = done.restored + (titleBack === null ? 0 : 1);
        q.markUndone.run(writeId);
        if (restored === 0) return { ok: true, state: stateOf(row), restored, skipped };
        const writers = JSON.parse(row.writers as string) as Writer[];
        q.update.run(
          titleBack ?? (row.title as string), titleBack === null ? (row.title_seq as number) : seq, titleBack === null ? (row.title_by as string) : JSON.stringify(author),
          seq, row.next_t as number, done.tabs.length, tabs, JSON.stringify([...writers, [seq, author.kind, author.id]].slice(-WRITERS_KEPT)),
          Math.max(row.cleared_floor as number, done.pruned), now(), row.id as string, current,
        );
        return { ok: true, state: stateOf(q.get.get(row.id as string) as Record<string, unknown>), restored, skipped };
      });
    },
    remove(id: string): boolean {
      return transaction(() => {
        q.removeWrites.run(id);
        return q.remove.run(id).changes > 0;
      });
    },
    dropThread(threadId: string): void {
      transaction(() => {
        q.dropThreadWrites.run(threadId);
        q.dropThread.run(threadId);
      });
    },
    close(): void {
      db.close();
    },
  };
}

export type SheetStore = ReturnType<typeof openSheetStore>;
