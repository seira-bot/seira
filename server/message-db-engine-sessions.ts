import type { DatabaseSync } from "node:sqlite";

export function ensureEngineSessions(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS engine_sessions (
      thread_id TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      provider TEXT NOT NULL,
      instance_id TEXT,
      first_at INTEGER NOT NULL,
      last_at INTEGER NOT NULL,
      PRIMARY KEY (thread_id, bot_id, session_id)
    );
    CREATE INDEX IF NOT EXISTS engine_sessions_bot ON engine_sessions(bot_id);
  `);
}
