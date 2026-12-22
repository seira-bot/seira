import type { DatabaseSync } from "node:sqlite";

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
