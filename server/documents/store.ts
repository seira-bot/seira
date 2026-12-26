import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, mkdirSync, openSync } from "node:fs";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { DOCUMENT_LIMITS as L, laterSave, type DocumentAuthor, type DocumentBlock, type DocumentBlockContent, type DocumentSave, type DocumentState, type DocumentSummary } from "../../shared/document.ts";
import { DATA_FORMAT } from "../data-format.ts";
import { applyGuestOps } from "./guest-ops.ts";
import { applyDocumentOps, type Refusal } from "./ops.ts";
import { followUndo, keepWrite, takeBack, type KeptWrite, type TitleState } from "./undo.ts";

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
  updated_at INTEGER NOT NULL,
  title_seq INTEGER NOT NULL DEFAULT 0,
  title_by TEXT NOT NULL DEFAULT 'null',
  writers TEXT NOT NULL DEFAULT '[]',
  guest_wrote INTEGER NOT NULL DEFAULT 0,
  guest_writers TEXT NOT NULL DEFAULT '[]',
  guest_changes INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS documents_thread ON documents(thread_id, created_at);
CREATE INDEX IF NOT EXISTS documents_updated ON documents(updated_at);
CREATE TABLE IF NOT EXISTS document_writes (
  write_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  document_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  kept TEXT NOT NULL,
  undone INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  own_seq INTEGER
);
CREATE INDEX IF NOT EXISTS document_writes_run ON document_writes(run_id);
CREATE INDEX IF NOT EXISTS document_writes_document ON document_writes(document_id, seq);
CREATE TABLE IF NOT EXISTS document_guest_writes (
  document_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  guest TEXT NOT NULL,
  seen INTEGER NOT NULL DEFAULT 0,
  bytes INTEGER NOT NULL,
  kept TEXT NOT NULL,
  PRIMARY KEY (document_id, seq)
);
CREATE TABLE IF NOT EXISTS document_versions (
  document_id TEXT PRIMARY KEY,
  seq INTEGER NOT NULL,
  title TEXT NOT NULL,
  blocks TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS document_pictures (
  document_id TEXT NOT NULL,
  name TEXT NOT NULL,
  PRIMARY KEY (document_id, name)
);
CREATE INDEX IF NOT EXISTS document_pictures_name ON document_pictures(name);
CREATE TABLE IF NOT EXISTS document_pending_pictures (
  name TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  PRIMARY KEY (name, thread_id)
);
`;

/** Columns that came after their table. Each has a default, so a version that does not know it still writes. */
const LATER_COLUMNS = [
  ["documents", "guest_wrote", "INTEGER NOT NULL DEFAULT 0"],
  ["documents", "guest_writers", "TEXT NOT NULL DEFAULT '[]'"],
  ["documents", "guest_changes", "INTEGER NOT NULL DEFAULT 0"],
  ["document_writes", "own_seq", "INTEGER"],
] as const;

export type DocumentWrite =
  | { ok: true; state: DocumentState; seen: number | null; writeId: string | null; added: string[]; changed: string[]; removed: string[] }
  | { ok: false; code: "document_not_found" } | { ok: false; code: "refused"; refused: Refusal[] };

export type DocumentUndo =
  | { ok: true; state: DocumentState; restored: number; skipped: number; changed: boolean }
  | { ok: false; code: "document_not_found" | "already_undone" | "document_too_big" };
/** `seq` is the change that the write became, also when the answer is to a repeat of it. */
export type DocumentGuestWrite =
  | { ok: true; state: DocumentState; seq: number; added: string[] }
  | { ok: false; code: "document_not_found" } | { ok: false; code: "refused"; refused: Refusal[] };
/** The document as it was when editing by guests last started. */
export interface DocumentVersion { seq: number; title: string; blocks: DocumentBlock[]; createdAt: number }
export type DocumentCreated = { ok: true; state: DocumentState } | { ok: false; code: "document_limit" } | { ok: false; code: "refused"; refused: Refusal[] };

/** One write, newest last: [seq, author kind, author id], then for a save with a key [key, added blocks]. Versions
 * before the key read the first three and keep the rest. A base older than all the writes that a document remembers
 * counts as having missed someone else's change. */
type Writer = [seq: number, kind: DocumentAuthor["kind"], id: string, key?: string, added?: string[]];
const same = (a: DocumentAuthor, b: DocumentAuthor) => a.kind === b.kind && a.id === b.id;
const savesOf = (writers: readonly Writer[], author: DocumentAuthor): DocumentSave[] =>
  writers.flatMap(([, kind, id, key, added]) => (key && added && kind === author.kind && id === author.id ? [{ key, added }] : []));
/** Security: a guest's words come in through `guestWrite` alone, which marks the document and has the rules for guests. */
const noGuest = (author: DocumentAuthor): void => { if (author.kind === "guest") throw new Error("A guest can only write with guestWrite."); };
const refuse = (refusal: Refusal): { ok: false; code: "refused"; refused: Refusal[] } => ({ ok: false, code: "refused", refused: [refusal] });
/** What the document's earlier saves say about one with this key: the same save again, or a refusal. */
function earlierSave(writers: readonly Writer[], author: DocumentAuthor, key: string, base: number): { again: Writer } | { refused: Refusal } | null {
  const own = writers.filter(([, kind, id, saved]) => saved && kind === author.kind && id === author.id);
  const again = own.find(([, , , saved]) => saved === key);
  if (again) return { again };
  // The page gave this save up and sent what it held again in a later one, so its text is older than the document's.
  if (own.some(([, , , saved]) => laterSave(saved!, key))) return { refused: { index: -1, code: "late_save", message: "A later save of the same page is already in the document." } };
  // The page sent this save before it knew that an earlier one of its own had arrived, so both hold the same new blocks.
  if (own.some(([at, , , saved]) => at > base && laterSave(key, saved!))) {
    return { refused: { index: -1, code: "unseen_save", message: "An earlier save of the same page arrived after your last read. Read the document again." } };
  }
  return null;
}

/** Documents, one SQLite file in the data folder. Every write is one transaction, so a document is never half changed. */
export function openDocumentStore(dataDir: string, options: {
  now?: () => number;
  /** Pictures wait for release after a later change. Read `pendingReleases()` for their names, also after the store opens. */
  onReleased?: () => void;
  /** After a change to this document is saved, also when the change is that it is gone. */
  onChanged?: (id: string) => void;
  /** Whether guests can write. Not before the version that writes data format 3: the one before it must read the mark. */
  guestsWrite?: boolean;
} = {}) {
  const guestsWrite = options.guestsWrite ?? DATA_FORMAT.writes >= 3;
  /** Security: where guests can write now. Only in memory, so a copy, a restored backup and every new start begin with none. */
  const openToGuests = new Set<string>();
  const guestsAllowed = () => { if (!guestsWrite) throw new Error("A guest cannot write in documents yet."); };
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
  for (const [table, column, type] of LATER_COLUMNS) {
    if (!db.prepare("SELECT 1 FROM pragma_table_info(?) WHERE name = ?").get(table, column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
  }
  // An older version of the app does not know these rows, so a document it deleted left them behind. The conversation of
  // its pictures is no longer known, so they wait for release without one.
  db.exec(`BEGIN IMMEDIATE;
    DELETE FROM document_writes WHERE document_id NOT IN (SELECT id FROM documents);
    DELETE FROM document_guest_writes WHERE document_id NOT IN (SELECT id FROM documents);
    DELETE FROM document_versions WHERE document_id NOT IN (SELECT id FROM documents);
    INSERT OR IGNORE INTO document_pending_pictures (name, thread_id)
      SELECT name, '' FROM document_pictures WHERE name NOT IN (SELECT p.name FROM document_pictures p JOIN documents d ON d.id = p.document_id);
    DELETE FROM document_pictures WHERE document_id NOT IN (SELECT id FROM documents);
    COMMIT`);
  const q = {
    get: db.prepare("SELECT * FROM documents WHERE id = ?"),
    byThread: db.prepare("SELECT id, thread_id, title, seq, block_count, creator, guest_wrote, created_at, updated_at FROM documents WHERE thread_id = ? ORDER BY created_at, id"),
    count: db.prepare("SELECT COUNT(*) AS n FROM documents WHERE thread_id = ?"),
    recent: db.prepare("SELECT id, thread_id, title, seq, block_count, creator, guest_wrote, created_at, updated_at FROM documents ORDER BY updated_at DESC, id LIMIT ?"),
    insert: db.prepare("INSERT INTO documents (id, thread_id, title, seq, next_b, block_count, blocks, creator, created_at, updated_at) VALUES (?, ?, ?, 0, 1, 0, '[]', ?, ?, ?)"),
    update: db.prepare("UPDATE documents SET title = ?, title_seq = ?, title_by = ?, seq = ?, next_b = ?, block_count = ?, blocks = ?, writers = ?, updated_at = ? WHERE id = ? AND seq = ?"),
    remove: db.prepare("DELETE FROM documents WHERE id = ?"),
    dropWrites: db.prepare("DELETE FROM document_writes WHERE document_id = ?"),
    putWrite: db.prepare("INSERT INTO document_writes (write_id, run_id, document_id, seq, kept, created_at, own_seq) VALUES (?, ?, ?, ?, ?, ?, ?)"),
    run: db.prepare("SELECT document_id, kept, undone FROM document_writes WHERE run_id = ? ORDER BY seq DESC"),
    runDocument: db.prepare("SELECT document_id FROM document_writes WHERE run_id = ? LIMIT 1"),
    joinRun: db.prepare("UPDATE document_writes SET run_id = ? WHERE write_id = ? AND undone = 0 AND EXISTS (SELECT 1 FROM document_writes AS first WHERE first.run_id = ? AND first.undone = 0 AND first.document_id = document_writes.document_id)"),
    markUndone: db.prepare("UPDATE document_writes SET undone = 1 WHERE run_id = ?"),
    open: db.prepare("SELECT write_id, kept FROM document_writes WHERE document_id = ? AND undone = 0"),
    keep: db.prepare("UPDATE document_writes SET kept = ? WHERE write_id = ?"),
    pruneWrites: db.prepare("DELETE FROM document_writes WHERE document_id = ? AND run_id NOT IN (SELECT run_id FROM document_writes WHERE document_id = ? AND COALESCE(own_seq, seq) > ?)"),
    // A run is dropped whole, and only once its newest write is past the limit.
    pruneBytes: db.prepare(`DELETE FROM document_writes WHERE document_id = ?1 AND run_id NOT IN (
      SELECT run_id FROM (SELECT run_id, SUM(LENGTH(CAST(kept AS BLOB))) OVER (ORDER BY seq DESC) AS total FROM document_writes WHERE document_id = ?1) WHERE total <= ?2)`),
    guestWrote: db.prepare("UPDATE documents SET guest_wrote = 1, guest_changes = guest_changes + 1, guest_writers = ? WHERE id = ?"),
    putGuestWrite: db.prepare("INSERT INTO document_guest_writes (document_id, seq, guest, bytes, kept) VALUES (?, ?, ?, ?, ?)"),
    guestWrites: db.prepare("SELECT seq, guest, kept FROM document_guest_writes WHERE document_id = ? ORDER BY seq DESC"),
    guestUnseen: db.prepare("SELECT guest, COUNT(*) AS writes, SUM(bytes) AS bytes FROM document_guest_writes WHERE document_id = ? AND seen = 0 GROUP BY guest"),
    seeGuestWrites: db.prepare("UPDATE document_guest_writes SET seen = 1 WHERE document_id = ? AND seq <= ? AND seen = 0"),
    skippedGuestWrite: db.prepare("UPDATE document_guest_writes SET kept = ?, bytes = ?, seen = 1 WHERE document_id = ? AND seq = ?"),
    keepGuestWrite: db.prepare("UPDATE document_guest_writes SET kept = ?, bytes = ? WHERE document_id = ? AND seq = ?"),
    dropGuestWrite: db.prepare("DELETE FROM document_guest_writes WHERE document_id = ? AND seq = ?"),
    dropGuestWrites: db.prepare("DELETE FROM document_guest_writes WHERE document_id = ?"),
    // Only what the person has looked at makes room, the oldest first.
    pruneGuestWrites: db.prepare(`DELETE FROM document_guest_writes WHERE document_id = ?1 AND seen = 1 AND seq NOT IN (
      SELECT seq FROM (SELECT seq, SUM(bytes) OVER newest AS total, COUNT(*) OVER newest AS writes FROM document_guest_writes WHERE document_id = ?1 WINDOW newest AS (ORDER BY seq DESC))
      WHERE total <= ?2 AND writes <= ?3)`),
    putVersion: db.prepare("INSERT OR REPLACE INTO document_versions (document_id, seq, title, blocks, created_at) SELECT id, seq, title, blocks, ? FROM documents WHERE id = ?"),
    version: db.prepare("SELECT seq, title, blocks, created_at FROM document_versions WHERE document_id = ?"),
    hasVersion: db.prepare("SELECT 1 AS found FROM document_versions WHERE document_id = ?"),
    dropVersion: db.prepare("DELETE FROM document_versions WHERE document_id = ?"),
    ofThread: db.prepare("SELECT id FROM documents WHERE thread_id = ?"),
    notePicture: db.prepare("INSERT OR IGNORE INTO document_pictures (document_id, name) VALUES (?, ?)"),
    pictures: db.prepare("SELECT name FROM document_pictures WHERE document_id = ? ORDER BY rowid"),
    forgetPicture: db.prepare("DELETE FROM document_pictures WHERE document_id = ? AND name = ?"),
    threadPicture: db.prepare("SELECT 1 AS found FROM document_pictures p JOIN documents d ON d.id = p.document_id WHERE p.name = ? AND d.thread_id = ? LIMIT 1"),
    pictureUsed: db.prepare("SELECT 1 AS found FROM document_pictures WHERE name = ? LIMIT 1"),
    allPictures: db.prepare("SELECT DISTINCT name FROM document_pictures"),
    pictureThreads: db.prepare("SELECT d.thread_id FROM document_pictures p JOIN documents d ON d.id = p.document_id WHERE p.name = ? UNION SELECT thread_id FROM document_pending_pictures WHERE name = ? AND thread_id <> ''"),
    queueRelease: db.prepare("INSERT OR IGNORE INTO document_pending_pictures (name, thread_id) VALUES (?, ?)"),
    pendingReleases: db.prepare("SELECT DISTINCT name FROM document_pending_pictures ORDER BY name"),
    releaseDone: db.prepare("DELETE FROM document_pending_pictures WHERE name = ?"),
  };

  const summaryOf = (row: Record<string, unknown>): DocumentSummary => ({
    id: row.id as string, threadId: row.thread_id as string, title: row.title as string, seq: row.seq as number, blockCount: row.block_count as number,
    createdBy: JSON.parse(row.creator as string) as DocumentAuthor, ...(row.guest_wrote ? { guestWrote: true as const } : {}), createdAt: row.created_at as number, updatedAt: row.updated_at as number,
  });
  const stateOf = (row: Record<string, unknown>): DocumentState => ({ ...summaryOf(row), blocks: JSON.parse(row.blocks as string) as DocumentBlock[] });
  const touched = new Set<string>();
  const transaction = <T>(run: () => T): T => {
    db.exec("BEGIN IMMEDIATE");
    let result: T;
    try {
      result = run();
      db.exec("COMMIT");
    } catch (error) {
      touched.clear();
      db.exec("ROLLBACK");
      throw error;
    }
    const ids = [...touched];
    touched.clear();
    for (const id of ids) {
      try {
        options.onChanged?.(id);
      } catch (error) {
        console.warn("documents: a saved change could not be passed on", error);
      }
    }
    return result;
  };
  /** The newest writes: those of guests, or those of people and bots. */
  const writersOf = (row: Record<string, unknown>, guests: boolean) => JSON.parse((guests ? row.guest_writers : row.writers) as string) as Writer[];
  /** Which change of people and bots this is. Those of guests don't count, so they push no bot's write out of reach of an undo. */
  const ownSeq = (row: Record<string, unknown>, seq: number) => seq - (row.guest_changes as number);
  /** Saves the blocks and title as change `seq` of the document, and forgets the writes that are too old to take back. */
  const save = (row: Record<string, unknown>, author: DocumentAuthor, next: { title: TitleState; nextB: number; blocks: string; blockCount: number }, kept?: DocumentSave): DocumentState => {
    const id = row.id as string, seq = (row.seq as number) + 1, guest = author.kind === "guest";
    const writer: Writer = kept ? [seq, author.kind, author.id, kept.key, kept.added] : [seq, author.kind, author.id];
    const writers = JSON.stringify([...writersOf(row, guest), writer].slice(-L.keptWriters));
    q.update.run(next.title.title, next.title.seq, JSON.stringify(next.title.by), seq, next.nextB, next.blockCount, next.blocks, guest ? row.writers as string : writers, now(), id, row.seq as number);
    if (guest) q.guestWrote.run(writers, id);
    else {
      const own = ownSeq(row, seq);
      if (own > L.keptChanges) q.pruneWrites.run(id, id, own - L.keptChanges);
    }
    touched.add(id);
    return stateOf(q.get.get(id) as Record<string, unknown>);
  };
  const picturesOf = (id: string): string[] => q.pictures.all(id).map((row) => (row as { name: string }).name);
  let queued = false;
  /** Runs a change, then says once that pictures wait for release if it left some without a document. */
  const releasing = <T>(run: () => T): T => {
    const result = transaction(run);
    if (queued) {
      queued = false;
      options.onReleased?.();
    }
    return result;
  };
  const letGo = (id: string, threadId: string, name: string) => {
    q.forgetPicture.run(id, name);
    if (q.pictureUsed.get(name) !== undefined) return;
    q.queueRelease.run(name, threadId);
    queued = true;
  };
  /** Keeps pictures for a document. One it stopped showing stays for an undo, until newer ones need its place. */
  const keepPictures = (id: string, threadId: string, names: readonly string[], blocks: readonly DocumentBlock[]) => {
    for (const name of names) q.notePicture.run(id, name);
    const kept = picturesOf(id);
    const saved = q.version.get(id) as { blocks: string } | undefined;
    const shown = new Set([...blocks, ...(saved ? JSON.parse(saved.blocks) as DocumentBlock[] : [])].map((block) => block.attachment));
    let over = kept.length - L.pictureFiles;
    for (const name of kept) {
      if (over <= 0) break;
      if (shown.has(name) || names.includes(name)) continue;
      letGo(id, threadId, name);
      over--;
    }
  };
  const erase = (id: string, threadId: string): boolean => {
    for (const name of picturesOf(id)) letGo(id, threadId, name);
    q.dropWrites.run(id);
    q.dropGuestWrites.run(id);
    q.dropVersion.run(id);
    openToGuests.delete(id);
    touched.add(id);
    return q.remove.run(id).changes > 0;
  };
  const title = (value: string) => value.replace(/\s+/g, " ").trim().slice(0, L.title) || "Untitled document";

  const full = (threadId: string) => (q.count.get(threadId) as { n: number }).n >= L.perThread;
  const insert = (input: { threadId: string; title: string; creator: DocumentAuthor }): DocumentState | null => {
    noGuest(input.creator);
    if (full(input.threadId)) return null;
    const id = `doc_${randomBytes(10).toString("hex").slice(0, 16)}`, at = now();
    q.insert.run(id, input.threadId, title(input.title), JSON.stringify(input.creator), at, at);
    return stateOf(q.get.get(id) as Record<string, unknown>);
  };

  /** Takes writes back as one change by `author`. `done` gets what was skipped of them, unless the document has no room. */
  const takeBackWrites = (row: Record<string, unknown>, writes: readonly KeptWrite[], author: DocumentAuthor, done: (left: readonly KeptWrite[]) => void): DocumentUndo => {
    noGuest(author);
    const seq = (row.seq as number) + 1;
    const titled: TitleState = { title: row.title as string, seq: row.title_seq as number, by: JSON.parse(row.title_by as string) as DocumentAuthor | null };
    const back = takeBack({ blocks: JSON.parse(row.blocks as string) as DocumentBlock[], title: titled }, writes, L.blocks);
    const restored = back.restored.size + (back.titleRestored ? 1 : 0);
    if (restored === 0) {
      done(back.left);
      return { ok: true, state: stateOf(row), restored, skipped: back.skipped, changed: false };
    }
    const blocks = JSON.stringify(back.blocks.map((block) => (back.restored.has(block.id) ? { ...block, seq, by: author } : block)));
    if (blocks.length > L.bytes) return { ok: false, code: "document_too_big" };
    done(back.left);
    const state = save(row, author, { title: back.titleRestored ? { title: back.title.title, seq, by: author } : titled, nextB: row.next_b as number, blocks, blockCount: back.blocks.length });
    const were = new Map(back.blocks.filter((block) => back.restored.has(block.id)).map((block) => [block.id, block.seq]));
    // The version that comes back can be a bot's or a guest's, whoever wrote over it.
    const follow = (kept: string, keep: (text: string) => void) => {
      const write = JSON.parse(kept) as KeptWrite;
      if (followUndo(write, were, back.titleRestored ? back.title.seq : null, seq)) keep(JSON.stringify(write));
    };
    for (const { write_id: writeId, kept } of q.open.all(state.id) as Array<{ write_id: string; kept: string }>) follow(kept, (text) => q.keep.run(text, writeId));
    for (const { seq: at, kept } of q.guestWrites.all(state.id) as Array<{ seq: number; kept: string }>) follow(kept, (text) => q.keepGuestWrite.run(text, Buffer.byteLength(text), state.id, at));
    return { ok: true, state, restored, skipped: back.skipped, changed: true };
  };

  return {
    /** The conversation already has as many documents as it may. */
    full,
    /** With a `reader`, also the saves that this reader made. Security: the saves of others are never in the answer. */
    get(id: string, reader?: DocumentAuthor): DocumentState | null {
      const row = q.get.get(id) as Record<string, unknown> | undefined;
      if (!row) return null;
      return { ...stateOf(row), ...(reader ? { saves: savesOf(writersOf(row, false), reader) } : {}) };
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
      return transaction(() => insert(input));
    },
    /** Makes a document that already has its blocks, whole or not at all. */
    createWith(input: { threadId: string; title: string; creator: DocumentAuthor; blocks: readonly DocumentBlockContent[] }): DocumentCreated {
      return transaction(() => {
        const made = insert(input);
        if (!made) return { ok: false, code: "document_limit" } as const;
        let nextB = 1;
        const applied = applyDocumentOps([], input.blocks.map((block) => ({ op: "insert", block })), { author: input.creator, seq: 1, base: 0, newId: () => `b${(nextB++).toString(36)}` });
        if (!applied.ok) {
          q.remove.run(made.id);
          return { ok: false, code: "refused", refused: applied.refused } as const;
        }
        q.update.run(made.title, 0, "null", 1, nextB, applied.blocks.length, JSON.stringify(applied.blocks), JSON.stringify([[1, input.creator.kind, input.creator.id]]), made.updatedAt, made.id, 0);
        return { ok: true, state: stateOf(q.get.get(made.id) as Record<string, unknown>) } as const;
      });
    },
    /** Applies a batch of ops, and a new title, as one change. A bot can't while guests can write. The same author's write with the same `key` counts once, and
     * one that arrives after a later save of the same page is refused, and so is one that was made without an earlier save
     * of the same page that is in the document. */
    write(id: string, input: { ops: readonly unknown[]; author: DocumentAuthor; base: number | null; title?: string; key?: string; pictureOk?(name: string): boolean }): DocumentWrite {
      noGuest(input.author);
      return releasing(() => {
        const row = q.get.get(id) as Record<string, unknown> | undefined;
        if (!row) return { ok: false, code: "document_not_found" } as const;
        // Security: a guest's text could make a bot write something of the chat into a page that guests read.
        if (input.author.kind === "bot" && openToGuests.has(id)) return refuse({ index: -1, code: "guests_editing", message: "People from outside edit this document now, so a bot can't change it. Read it, and tell the person what you would change." });
        const current = row.seq as number, seq = current + 1;
        // Security: a base above the document's own change would make every block look already read.
        const base = input.base ?? -1;
        if (base > current) return refuse({ index: -1, code: "bad_seq", message: `seq ${base} is newer than the document (${current}). Read it again.` });
        const author = input.author;
        const writers = writersOf(row, false);
        const earlier = input.key ? earlierSave(writers, author, input.key, base) : null;
        if (earlier && "again" in earlier) return { ok: true, state: stateOf(row), seen: input.base, writeId: null, added: earlier.again[4] ?? [], changed: [], removed: [] } as const;
        if (earlier) return refuse(earlier.refused);
        const renamed = input.title === undefined ? null : title(input.title);
        const titled: TitleState = { title: row.title as string, seq: row.title_seq as number, by: JSON.parse(row.title_by as string) as DocumentAuthor | null };
        if (renamed !== null && renamed !== titled.title && titled.seq > base && titled.by && !same(titled.by, author)) {
          return refuse({ index: -1, code: "document_changed", message: "Someone else renamed this document after your last read. Read it again." });
        }
        const known = new Set(picturesOf(id));
        let nextB = row.next_b as number;
        const before = JSON.parse(row.blocks as string) as DocumentBlock[];
        const applied = applyDocumentOps(before, input.ops, {
          author, seq, base, newId: () => `b${(nextB++).toString(36)}`, pictureOk: (name) => known.has(name) || input.pictureOk?.(name) === true,
          // One person can have the document open in two windows. A page that names its saves finds its own again after a lost
          // answer, so what is newer than its base came from elsewhere. Without a key it could be the page's own save.
          checksOwn: author.kind === "person" && input.key !== undefined,
        });
        if (!applied.ok) return { ok: false, code: "refused", refused: applied.refused } as const;
        const titleChanged = renamed !== null && renamed !== titled.title;
        const state = save(row, author, { title: titleChanged ? { title: renamed, seq, by: author } : titled, nextB, blocks: JSON.stringify(applied.blocks), blockCount: applied.blocks.length },
          input.key && applied.added.length <= L.opsPerWrite ? { key: input.key, added: applied.added } : undefined);
        const brought = [...new Set(applied.blocks.flatMap((block) => (block.attachment && !known.has(block.attachment) ? [block.attachment] : [])))];
        if (brought.length) keepPictures(id, row.thread_id as string, brought, applied.blocks);
        let writeId: string | null = null;
        if (author.kind === "bot") {
          writeId = `dw_${randomBytes(12).toString("hex")}`;
          const kept = keepWrite({ seq, before, ops: input.ops, added: applied.added, changed: applied.changed, removed: applied.removed, title: titleChanged ? titled : null });
          q.putWrite.run(writeId, writeId, id, seq, JSON.stringify(kept), now(), ownSeq(row, seq));
          q.pruneBytes.run(id, L.keptBytes);
        }
        // What the writer has now seen: everything, unless someone else wrote after its base. Then it keeps its base, so
        // its next write is still checked against the change it never read.
        const oldest = writers[0]?.[0] ?? 1;
        const othersWrote = (base + 1 < oldest && current > base) || [...writers, ...writersOf(row, true)].some(([at, kind, who]) => at > base && (kind !== author.kind || who !== author.id));
        return { ok: true, state, seen: input.base === null ? null : othersWrote ? input.base : seq, writeId, added: applied.added, changed: applied.changed, removed: applied.removed } as const;
      });
    },
    /** Saves the document as it is now, in place of an earlier saved version. Guests can write from then on, until
     * `stopGuests` or until the store closes. */
    startGuests(id: string): boolean {
      guestsAllowed();
      if (q.putVersion.run(now(), id).changes === 0) return false;
      openToGuests.add(id);
      return true;
    },
    /** Lets guests write again after a restart, over the version saved when editing started. False when there is none.
     * Security: the caller knows that this is the server where the person turned editing on, and no copy of it. */
    resumeGuests(id: string): boolean {
      guestsAllowed();
      if (!q.hasVersion.get(id)) return false;
      openToGuests.add(id);
      return true;
    },
    /** No guest's write lands from here on. What guests wrote can still be undone. */
    stopGuests(id: string): void {
      openToGuests.delete(id);
    },
    versionBeforeGuests(id: string): DocumentVersion | null {
      const row = q.version.get(id) as { seq: number; title: string; blocks: string; created_at: number } | undefined;
      return row ? { seq: row.seq, title: row.title, blocks: JSON.parse(row.blocks) as DocumentBlock[], createdAt: row.created_at } : null;
    },
    /** Applies the ops of a guest, all or nothing, and once for each `key`. The caller limits how often and how much. */
    guestWrite(id: string, input: { guest: string; key: string; base: number; ops: unknown }): DocumentGuestWrite {
      guestsAllowed();
      return transaction(() => {
        const row = q.get.get(id) as Record<string, unknown> | undefined;
        if (!row) return { ok: false, code: "document_not_found" } as const;
        if (!openToGuests.has(id)) return refuse({ index: -1, code: "guest_closed", message: "This document is not open for editing." });
        const author: DocumentAuthor = { kind: "guest", id: input.guest }, seq = (row.seq as number) + 1;
        const writers = writersOf(row, true);
        const earlier = earlierSave(writers, author, input.key, input.base);
        if (earlier && "again" in earlier) return { ok: true, state: stateOf(row), seq: earlier.again[0], added: earlier.again[4] ?? [] } as const;
        if (earlier) return refuse(earlier.refused);
        // This key can be of a write that is no longer among the writers, and would then count twice.
        if (writers.length >= L.keptWriters && input.base + 1 < writers[0]![0]) return refuse({ index: -1, code: "late_save", message: "The document has changed too often since. Read it again." });
        let nextB = row.next_b as number;
        const before = JSON.parse(row.blocks as string) as DocumentBlock[];
        const applied = applyGuestOps(before, input.ops, { guest: input.guest, seq, base: input.base, newId: () => `b${(nextB++).toString(36)}` });
        if (!applied.ok) return { ok: false, code: "refused", refused: applied.refused } as const;
        const kept = JSON.stringify(keepWrite({ seq, before, ops: input.ops as unknown[], added: applied.added, changed: applied.changed, removed: applied.removed, title: null }));
        const bytes = Buffer.byteLength(kept), unseen = q.guestUnseen.all(id) as Array<{ guest: string; writes: number; bytes: number }>;
        const isFull = (ofGuests: typeof unseen, share: number) =>
          ofGuests.reduce((sum, one) => sum + one.writes, 0) >= L.guestKeptWrites * share || ofGuests.reduce((sum, one) => sum + one.bytes, bytes) > L.guestKeptBytes * share;
        if (isFull(unseen, 1) || isFull(unseen.filter((one) => one.guest === input.guest), L.guestOwnShare)) {
          return refuse({ index: -1, code: "guest_undo_full", message: "The owner has to look at the latest changes before guests can write again." });
        }
        const title: TitleState = { title: row.title as string, seq: row.title_seq as number, by: JSON.parse(row.title_by as string) as DocumentAuthor | null };
        const state = save(row, author, { title, nextB, blocks: JSON.stringify(applied.blocks), blockCount: applied.blocks.length }, { key: input.key, added: applied.added });
        q.putGuestWrite.run(id, seq, input.guest, bytes, kept);
        q.pruneGuestWrites.run(id, L.guestKeptBytes, L.guestKeptWrites);
        return { ok: true, state, seq, added: applied.added } as const;
      });
    },
    /** The person has looked at the document as it was at change `seq`: guests' writes up to it no longer hold up new ones. */
    sawGuests(id: string, seq: number): void {
      q.seeGuestWrites.run(id, seq);
    },
    /** Takes back what guests wrote, or one of them, as one change by `author`. What anyone changed after them stays,
     * and what they wrote under it stays on the list as looked at, for when that change is undone. */
    undoGuests(id: string, author: DocumentAuthor, guest?: string): DocumentUndo {
      return transaction(() => {
        const row = q.get.get(id) as Record<string, unknown> | undefined;
        if (!row) return { ok: false, code: "document_not_found" } as const;
        const writes = (q.guestWrites.all(id) as Array<{ seq: number; guest: string; kept: string }>).filter((write) => guest === undefined || write.guest === guest);
        return takeBackWrites(row, writes.map((write) => JSON.parse(write.kept) as KeptWrite), author, (left) => {
          const skipped = new Map(left.map((write) => [write.seq, JSON.stringify(write)]));
          for (const write of writes) {
            const kept = skipped.get(write.seq);
            if (kept === undefined) q.dropGuestWrite.run(id, write.seq);
            else q.skippedGuestWrite.run(kept, Buffer.byteLength(kept), id, write.seq);
          }
        });
      });
    },
    /** Counts a bot's write with the run of writes named by `runId`, so one undo takes all of them back. False when that
     * run was undone, is too old or belongs to another document: the write then stays a run of its own. */
    joinRun(writeId: string, runId: string): boolean {
      return q.joinRun.run(runId, writeId, runId).changes > 0;
    },
    /** The document a run of bot writes changed, for as long as the run can be taken back or was undone. */
    writtenDocument(runId: string): DocumentSummary | null {
      const written = q.runDocument.get(runId) as { document_id: string } | undefined;
      const row = written && (q.get.get(written.document_id) as Record<string, unknown> | undefined);
      return row ? summaryOf(row) : null;
    },
    /** Takes a run of bot writes back, as one change by `author`. What anyone changed after the bot stays. */
    undo(runId: string, author: DocumentAuthor): DocumentUndo {
      return transaction(() => {
        const writes = q.run.all(runId) as Array<{ document_id: string; kept: string; undone: number }>;
        const row = writes[0] && (q.get.get(writes[0].document_id) as Record<string, unknown> | undefined);
        if (!row) return { ok: false, code: "document_not_found" } as const;
        if (writes.some((write) => write.undone === 1)) return { ok: false, code: "already_undone" } as const;
        return takeBackWrites(row, writes.map((write) => JSON.parse(write.kept) as KeptWrite), author, () => q.markUndone.run(runId));
      });
    },
    /** With `untouched`, only a document that nobody wrote in, renamed or gave a picture. */
    remove(id: string, options: { untouched?: boolean } = {}): boolean {
      return releasing(() => {
        const row = q.get.get(id) as Record<string, unknown> | undefined;
        if (!row || (options.untouched && (row.seq !== 0 || picturesOf(id).length > 0))) return false;
        return erase(id, row.thread_id as string);
      });
    },
    dropThread(threadId: string): void {
      releasing(() => { for (const row of q.ofThread.all(threadId)) erase((row as { id: string }).id, threadId); });
    },
    /** Keeps an uploaded picture for a document, so a later write may show it. False when the document is gone. */
    addPicture(id: string, name: string): boolean {
      return releasing(() => {
        const row = q.get.get(id) as Record<string, unknown> | undefined;
        if (!row) return false;
        keepPictures(id, row.thread_id as string, [name], stateOf(row).blocks);
        return true;
      });
    },
    /** Whether a document of this conversation keeps the picture. */
    hasPicture(threadId: string, name: string): boolean {
      return q.threadPicture.get(name, threadId) !== undefined;
    },
    /** The names of every picture a document keeps. */
    pictures(): string[] {
      return q.allPictures.all().map((row) => (row as { name: string }).name);
    },
    /** The conversations of the documents that keep the picture. One that waits for release keeps the readers it had until its file is gone. */
    threadsUsingPicture(name: string): string[] {
      return q.pictureThreads.all(name, name).map((row) => (row as { thread_id: string }).thread_id);
    },
    /** Gives up a stored picture that no document took. */
    dropPicture(threadId: string, name: string): void {
      releasing(() => {
        q.queueRelease.run(name, threadId);
        queued = true;
      });
    },
    /** The pictures no document keeps that the server has not released yet. They survive a restart. */
    pendingReleases(): string[] {
      return q.pendingReleases.all().map((row) => (row as { name: string }).name);
    },
    releaseDone(name: string): void {
      q.releaseDone.run(name);
    },
    close(): void {
      db.close();
    },
  };
}

export type DocumentStore = ReturnType<typeof openDocumentStore>;
