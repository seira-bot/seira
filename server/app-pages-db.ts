import { prepared } from "./message-db.ts";

/** The pages bots showed with show_html, newest first, at most `limit`: an MCP server's app is the server's view, not a
 * page the person keeps, so it is left out. */
export function recentAppPages(limit: number): Array<{ threadId: string; messageId: string; at: number; title: string }> {
  const rows = prepared(
    "SELECT thread_id AS threadId, id AS messageId, at, json_extract(json, '$.app.title') AS title FROM messages " +
    "WHERE kind = 'app' AND coalesce(json_extract(json, '$.app.source'), 'html') <> 'mcp' AND json_extract(json, '$.app.doc') IS NOT NULL " +
    "ORDER BY at DESC, rowid DESC LIMIT ?",
  ).all(limit) as Array<{ threadId: string; messageId: string; at: number; title: unknown }>;
  return rows.map((row) => ({ ...row, title: typeof row.title === "string" && row.title.trim() ? row.title : "Page" }));
}
