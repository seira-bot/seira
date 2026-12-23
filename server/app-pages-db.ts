import { prepared } from "./message-db.ts";

/** The pages bots showed with show_html, newest first, at most `limit`, of one conversation when `threadId` is given: an MCP server's app is the server's view, not a
 * page the person keeps, so it is left out. */
export function recentAppPages(limit: number, threadId?: string): Array<{ threadId: string; messageId: string; at: number; title: string; doc: string; publishedUrl?: string }> {
  const rows = prepared(
    "SELECT thread_id AS threadId, id AS messageId, at, json_extract(json, '$.app.title') AS title, json_extract(json, '$.app.doc') AS doc, " +
    "CASE WHEN json_extract(json, '$.publishedPage.state') = 'live' THEN json_extract(json, '$.publishedPage.url') END AS publishedUrl FROM messages " +
    "WHERE kind = 'app' AND coalesce(json_extract(json, '$.app.source'), 'html') <> 'mcp' AND json_extract(json, '$.app.doc') IS NOT NULL " +
    `${threadId ? "AND thread_id = ? " : ""}ORDER BY at DESC, rowid DESC LIMIT ?`,
  ).all(...(threadId ? [threadId, limit] : [limit])) as Array<{ threadId: string; messageId: string; at: number; title: unknown; doc: string; publishedUrl: unknown }>;
  return rows.map(({ publishedUrl, title, ...row }) => ({
    ...row, title: typeof title === "string" && title.trim() ? title : "Page", ...(typeof publishedUrl === "string" && publishedUrl ? { publishedUrl } : {}),
  }));
}
