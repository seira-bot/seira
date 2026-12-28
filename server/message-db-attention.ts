import type { DatabaseSync } from "node:sqlite";

import { personWrote } from "../shared/person-wait.ts";
import type { Message } from "./store.ts";

export function attentionSelect(multiExecuteInput: string): string {
  return "SELECT thread_id AS threadId, id, at, kind, json_extract(json, '$.from.botId') AS fromBotId, json_extract(json, '$.digest.botId') AS digestBotId, " +
    "json_extract(json, '$.tool.name') AS name, json_extract(json, '$.tool.setup') AS setup, json_extract(json, '$.tool.place') AS place, " +
    "json_extract(json, '$.tool.nameCode') AS nameCode, json_extract(json, '$.tool.nameParams') AS nameParams, " +
    `substr(json_extract(json, '$.tool.output'), 1, 2000) AS output, ${multiExecuteInput}, ` +
    "CASE WHEN kind = 'options' THEN json_extract(json, '$.card') END AS card";
}

export interface AnsweredCardRow { threadId: string; id: string; at: number; card: string; fromBotId: string | null; copyOf: string | null }

/** Every settled card that was asked since `since`, newest first; an inbox copy is not one. Read one at a time: a caller
 * stops once it has enough. */
export function answeredCards(db: DatabaseSync, workKinds: string, since: number): IterableIterator<AnsweredCardRow> {
  return db.prepare(
    "SELECT thread_id AS threadId, id, at, json_extract(json, '$.card') AS card, json_extract(json, '$.from.botId') AS fromBotId, json_extract(json, '$.automation.copyOf') AS copyOf " +
    `FROM messages INDEXED BY messages_work_at WHERE ${workKinds} AND kind = 'options' AND at >= ? ` +
    "AND json_extract(json, '$.card.requestId') IS NOT NULL AND json_extract(json, '$.card.answered') IS NOT NULL " +
    "AND json_extract(json, '$.helperIntro') IS NULL AND json_extract(json, '$.inbox') IS NULL ORDER BY at DESC",
  ).iterate(since) as unknown as IterableIterator<AnsweredCardRow>;
}

/** Whether a message of the thread carries the stored file `name` in its `attachments` list. Text that only names the file does not count. */
export function attachmentCarried(db: DatabaseSync, threadId: string, name: string): boolean {
  if (!threadId || !name) return false;
  const row = db
    .prepare("SELECT 1 AS found FROM messages m, json_each(m.json, '$.attachments') a WHERE m.thread_id = ? AND json_extract(a.value, '$.path') IN (?, ?) LIMIT 1")
    .get(threadId, name, `/api/attachments/${name}`);
  return row !== undefined;
}

export function workingGoalRuns(db: DatabaseSync): Array<{ threadId: string; message: Message }> {
  const rows = db
    .prepare("SELECT thread_id, json FROM messages WHERE kind = 'goal.run' AND json_extract(json, '$.goalRun.status') = 'working'")
    .all() as Array<{ thread_id: string; json: string }>;
  return rows.map((row) => ({ threadId: row.thread_id, message: JSON.parse(row.json) as Message }));
}

export interface GoalRunRow { goal: string; coordinatorBotId: string; status: string }

/** What a goal run of this conversation is for and which bot leads it and how it stands, from its card. */
export function goalRun(db: DatabaseSync, threadId: string, runId: string): GoalRunRow | undefined {
  return db
    .prepare(
      "SELECT json_extract(json, '$.goalRun.goal') AS goal, json_extract(json, '$.goalRun.coordinatorBotId') AS coordinatorBotId, json_extract(json, '$.goalRun.status') AS status " +
      "FROM messages INDEXED BY messages_goal_run WHERE kind = 'goal.run' AND thread_id = ? AND json_extract(json, '$.goalRun.runId') = ? LIMIT 1",
    )
    .get(threadId, runId) as unknown as GoalRunRow | undefined;
}

/** Unread notifications that name a request, with the conversation that holds its card. */
export function unreadAsks(db: DatabaseSync) {
  const rows = db.prepare("SELECT id, kind, thread_id AS threadId, for_person AS forPerson, request_id AS requestId, asked_in AS askedIn FROM notification_log WHERE read = 0 AND (request_id IS NOT NULL OR asked_in IS NOT NULL)")
    .all() as Array<{ id: string; kind: string; threadId: string; forPerson: string | null; requestId: string | null; askedIn: string | null }>;
  return rows.map(({ id, kind, threadId, forPerson, requestId, askedIn }) => {
    const ask = askedIn ? JSON.parse(askedIn) as { threadId: string; requestId: string } : { threadId, requestId: requestId! };
    return { id, kind, threadId, ...(forPerson ? { forPerson } : {}), askThreadId: ask.threadId, requestId: ask.requestId };
  });
}

/** The request behind a notification that opens another conversation than the one that asked. Kept here only: a client
 * answers `requestId` in the notification's own `threadId`. */
export function askedIn(db: DatabaseSync, id: string, ask: { threadId: string; requestId: string }): void {
  db.prepare("UPDATE notification_log SET asked_in = ? WHERE id = ?").run(JSON.stringify({ threadId: ask.threadId, requestId: ask.requestId }), id);
}

/** When a bot first finished what a person wrote in this conversation after `since`. */
export function carriedOnAt(db: DatabaseSync, threadId: string, botId: string, since: number): number | undefined {
  const rows = db.prepare(
    "SELECT turn.at AS at, asked.json AS asked FROM messages turn INDEXED BY messages_thread_at " +
    "JOIN messages asked ON asked.thread_id = turn.thread_id AND asked.id = json_extract(turn.json, '$.requestMessageId') " +
    "WHERE turn.thread_id = ? AND turn.at > ? AND asked.at > ? AND turn.kind = 'digest' " +
    "AND json_extract(turn.json, '$.turnSucceeded') = 1 AND json_extract(turn.json, '$.digest.botId') = ? ORDER BY turn.at",
  ).iterate(threadId, since, since, botId) as unknown as Iterable<{ at: number; asked: string }>;
  for (const row of rows) if (personWrote(JSON.parse(row.asked) as Message)) return row.at;
  return undefined;
}
