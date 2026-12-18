import type { DriverKind, RuntimeEvent } from "./contracts.ts";
import { prepared } from "./message-db.ts";

/** A native engine session (a Claude session id, a Codex thread id, a Pi session file) that a bot's turn in a thread ran in. */
export interface EngineSessionRecord {
  threadId: string;
  botId: string;
  sessionId: string;
  provider: DriverKind;
  instanceId: string | null;
  firstAt: number;
  lastAt: number;
}

const RECORD =
  "INSERT INTO engine_sessions (thread_id, bot_id, session_id, provider, instance_id, first_at, last_at) VALUES (?, ?, ?, ?, ?, ?, ?) " +
  "ON CONFLICT(thread_id, bot_id, session_id) DO UPDATE SET provider = excluded.provider, instance_id = excluded.instance_id, last_at = excluded.last_at";
const COLUMNS = "thread_id, bot_id, session_id, provider, instance_id, first_at, last_at";

type Row = { thread_id: string; bot_id: string; session_id: string; provider: string; instance_id: string | null; first_at: number; last_at: number };
const fromRow = (row: Row): EngineSessionRecord => ({
  threadId: row.thread_id, botId: row.bot_id, sessionId: row.session_id, provider: row.provider,
  instanceId: row.instance_id, firstAt: row.first_at, lastAt: row.last_at,
});

export function recordEngineSession(botId: string, event: RuntimeEvent, now = Date.now()): void {
  if (event.type !== "session.started" || !event.sessionId) return;
  try {
    prepared(RECORD).run(event.threadId, botId, event.sessionId, event.provider, event.providerInstanceId ?? null, now, now);
  } catch (error) {
    console.warn(`engine sessions: did not record session ${event.sessionId} of thread ${event.threadId}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function engineSessionsOfThread(threadId: string): EngineSessionRecord[] {
  return (prepared(`SELECT ${COLUMNS} FROM engine_sessions WHERE thread_id = ? ORDER BY first_at, rowid`).all(threadId) as Row[]).map(fromRow);
}

export function engineSessionsOfBot(botId: string): EngineSessionRecord[] {
  return (prepared(`SELECT ${COLUMNS} FROM engine_sessions WHERE bot_id = ? ORDER BY first_at, rowid`).all(botId) as Row[]).map(fromRow);
}
