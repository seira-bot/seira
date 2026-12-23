import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { DOCUMENT_LIMITS as L, type DocumentAuthor, type DocumentBlock, type DocumentState, type DocumentSummary } from "../../shared/document.ts";
import { applyDocumentOps, type Refusal } from "./ops.ts";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS documents (
  id TEXT PRIMARY KEY,
  thread_id TEXT NOT NULL,
  title TEXT NOT NULL,
  seq INTEGER NOT NULL,
  next_b INTEGER NOT NULL,
  block_count INTEGER NOT NULL,
  blocks TEXT NOT NULL,
  creator TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS documents_thread ON documents(thread_id, created_at);
CREATE INDEX IF NOT EXISTS documents_updated ON documents(updated_at);
`;

export type DocumentWrite =
  | { ok: true; state: DocumentState; added: string[]; changed: string[]; removed: string[] }
  | { ok: false; code: "document_not_found" } | { ok: false; code: "refused"; refused: Refusal[] };

/** Documents, one SQLite file in the data folder. Every write is one transaction, so a document is never half changed. */
export function openDocumentStore(dataDir: string, options: { now?: () => number } = {}) {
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
  db.exec(SCHEMA);
  const q = {
    get: db.prepare("SELECT * FROM documents WHERE id = ?"),
    byThread: db.prepare("SELECT id, thread_id, title, seq, block_count, creator, created_at, updated_at FROM documents WHERE thread_id = ? ORDER BY created_at, id"),
    count: db.prepare("SELECT COUNT(*) AS n FROM documents WHERE thread_id = ?"),
    recent: db.prepare("SELECT id, thread_id, title, seq, block_count, creator, created_at, updated_at FROM documents ORDER BY updated_at DESC, id LIMIT ?"),
    insert: db.prepare("INSERT INTO documents (id, thread_id, title, seq, next_b, block_count, blocks, creator, created_at, updated_at) VALUES (?, ?, ?, 0, 1, 0, '[]', ?, ?, ?)"),
    update: db.prepare("UPDATE documents SET title = ?, seq = ?, next_b = ?, block_count = ?, blocks = ?, updated_at = ? WHERE id = ? AND seq = ?"),
    remove: db.prepare("DELETE FROM documents WHERE id = ?"),
    dropThread: db.prepare("DELETE FROM documents WHERE thread_id = ?"),
  };

  const summaryOf = (row: Record<string, unknown>): DocumentSummary => ({
    id: row.id as string, threadId: row.thread_id as string, title: row.title as string, seq: row.seq as number, blockCount: row.block_count as number,
    createdBy: JSON.parse(row.creator as string) as DocumentAuthor, createdAt: row.created_at as number, updatedAt: row.updated_at as number,
  });
  const stateOf = (row: Record<string, unknown>): DocumentState => ({ ...summaryOf(row), blocks: JSON.parse(row.blocks as string) as DocumentBlock[] });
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
  const title = (value: string) => value.replace(/\s+/g, " ").trim().slice(0, L.title) || "Untitled document";

  return {
    get(id: string): DocumentState | null {
      const row = q.get.get(id) as Record<string, unknown> | undefined;
      return row ? stateOf(row) : null;
    },
    summary(id: string): DocumentSummary | null {
      const row = q.get.get(id) as Record<string, unknown> | undefined;
      return row ? summaryOf(row) : null;
    },
    list(threadId: string): DocumentSummary[] {
      return q.byThread.all(threadId).map((row) => summaryOf(row as Record<string, unknown>));
    },
    recent(limit: number): DocumentSummary[] {
      return q.recent.all(limit).map((row) => summaryOf(row as Record<string, unknown>));
    },
    /** Null when the conversation already has as many documents as it may. */
    create(input: { threadId: string; title: string; creator: DocumentAuthor }): DocumentState | null {
      return transaction(() => {
        if ((q.count.get(input.threadId) as { n: number }).n >= L.perThread) return null;
        const id = `doc_${randomBytes(10).toString("hex").slice(0, 16)}`, at = now();
        q.insert.run(id, input.threadId, title(input.title), JSON.stringify(input.creator), at, at);
        return stateOf(q.get.get(id) as Record<string, unknown>);
      });
    },
    /** Applies a batch of ops, and a new title, as one change. */
    write(id: string, input: { ops: readonly unknown[]; author: DocumentAuthor; base: number; title?: string }): DocumentWrite {
      return transaction(() => {
        const row = q.get.get(id) as Record<string, unknown> | undefined;
        if (!row) return { ok: false, code: "document_not_found" } as const;
        const seq = (row.seq as number) + 1;
        let nextB = row.next_b as number;
        const applied = applyDocumentOps(JSON.parse(row.blocks as string) as DocumentBlock[], input.ops, {
          author: input.author, seq, base: input.base, newId: () => `b${(nextB++).toString(36)}`,
        });
        if (!applied.ok) return { ok: false, code: "refused", refused: applied.refused } as const;
        q.update.run(input.title === undefined ? (row.title as string) : title(input.title), seq, nextB, applied.blocks.length, JSON.stringify(applied.blocks), now(), id, row.seq as number);
        return { ok: true, state: stateOf(q.get.get(id) as Record<string, unknown>), added: applied.added, changed: applied.changed, removed: applied.removed } as const;
      });
    },
    remove(id: string): boolean {
      return q.remove.run(id).changes > 0;
    },
    dropThread(threadId: string): void {
      q.dropThread.run(threadId);
    },
    close(): void {
      db.close();
    },
  };
}

export type DocumentStore = ReturnType<typeof openDocumentStore>;
