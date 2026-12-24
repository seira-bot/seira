import type { DatabaseSync } from "node:sqlite";

import type { WhatsAppImport } from "../../shared/whatsapp-import.ts";

/** An import that heard nothing for this long is `stopped`. After a start, every import gets this long again. */
export const WA_IMPORT_QUIET_MS = 10 * 60_000;

/**
 * How far the import of older messages is, for the person to see. `wa/chats.db` keeps only that an import began, that it
 * ended and that the person closed its card. The counts come from the stored messages, so they are right after a restart.
 */
export interface ImportProgress {
  /** The number was linked just now, so its phone starts to send. */
  begin(numberId: string): void;
  /** A batch is stored. `last`: the phone has no more. */
  batch(numberId: string, last: boolean): void;
  /** The imports that the person did not close, newest first. */
  list(): WhatsAppImport[];
  /** The person closed the card. The import goes on. False when there is no such card. */
  close(numberId: string): boolean;
}

export function openImportProgress(db: DatabaseSync, options: { now: () => number; removed: (numberId: string) => boolean }): ImportProgress {
  const { now, removed } = options;
  db.exec(`CREATE TABLE IF NOT EXISTS wa_import (
    number_id TEXT PRIMARY KEY,
    done INTEGER NOT NULL DEFAULT 0,
    closed INTEGER NOT NULL DEFAULT 0
  )`);
  // The counts are read every few seconds while an import runs, and a number can have hundreds of thousands of messages.
  db.exec("CREATE INDEX IF NOT EXISTS wa_message_imported ON wa_message (number_id, chat_jid) WHERE source = 'history' AND deleted = 0");
  const add = db.prepare("INSERT OR IGNORE INTO wa_import (number_id) VALUES (?)");
  const finish = db.prepare("UPDATE wa_import SET done = 1 WHERE number_id = ?");
  const hide = db.prepare("UPDATE wa_import SET closed = 1 WHERE number_id = ? AND closed = 0");
  const open = db.prepare("SELECT number_id, done FROM wa_import WHERE closed = 0 ORDER BY rowid DESC");
  const count = db.prepare("SELECT COUNT(*) AS messages, COUNT(DISTINCT chat_jid) AS chats FROM wa_message WHERE number_id = ? AND source = 'history' AND deleted = 0");

  const openedAt = now();
  const heardAt = new Map<string, number>();
  /** Counting reads every row of the number, so a count stays until the next batch. */
  const counts = new Map<string, { messages: number; chats: number }>();

  function countOf(numberId: string): { messages: number; chats: number } {
    const known = counts.get(numberId);
    if (known) return known;
    const row = count.get(numberId) as { messages: number; chats: number };
    const fresh = { messages: row.messages, chats: row.chats };
    counts.set(numberId, fresh);
    return fresh;
  }

  return {
    begin(numberId) {
      if (removed(numberId)) return;
      add.run(numberId);
      heardAt.set(numberId, now());
    },
    batch(numberId, last) {
      if (removed(numberId)) return;
      add.run(numberId);
      if (last) finish.run(numberId);
      heardAt.set(numberId, now());
      counts.delete(numberId);
    },
    list: () => (open.all() as { number_id: string; done: number }[]).filter((row) => !removed(row.number_id)).map((row) => ({
      number: row.number_id,
      state: row.done === 1 ? "done" : now() - (heardAt.get(row.number_id) ?? openedAt) < WA_IMPORT_QUIET_MS ? "running" : "stopped",
      ...countOf(row.number_id),
    })),
    close: (numberId) => Number(hide.run(numberId).changes) > 0,
  };
}
