import { sha256Hex } from "./common";
import type { AppEnv, Deps } from "./env";
import { collaboratorRole, getIssueComment, listIssueComments, type GitHubComment } from "./github";

export const QUESTION_MAX = 600;
const OPEN = "<!-- seira-ask -->";
const CLOSE = "<!-- /seira-ask -->";
const OVERLAP_SECONDS = 60;
const RECHECK = 3;
const WRITE_ROLES = new Set(["admin", "maintain", "write"]);

/** The question in a comment that starts with `<!-- seira-ask -->`, or null. A marker later in the comment, such as in a quote, is not a question. */
export function questionOf(body: string | null | undefined): string | null {
  if (typeof body !== "string") return null;
  const lead = body.trimStart();
  if (!lead.startsWith(OPEN)) return null;
  let block = lead.slice(OPEN.length);
  const end = block.indexOf(CLOSE);
  if (end >= 0) block = block.slice(0, end);
  const visible = Array.from(block.replace(/<!--[\s\S]*?(?:-->|$)/g, ""))
    .filter((char) => {
      const code = char.charCodeAt(0);
      return code === 0x09 || code === 0x0a || code === 0x0d || (code >= 0x20 && code !== 0x7f);
    })
    .join("");
  let text = visible.replace(/\s+/g, " ").trim();
  if (text.length > QUESTION_MAX) {
    let keep = QUESTION_MAX - 1;
    const last = text.charCodeAt(keep - 1);
    if (last >= 0xd800 && last <= 0xdbff) keep -= 1;
    text = `${text.slice(0, keep).trimEnd()}…`;
  }
  return text || null;
}

const botLogins = (env: AppEnv) =>
  new Set((env.QUESTION_BOTS ?? "").split(",").map((login) => login.trim().toLowerCase()).filter(Boolean));

export type TrustCache = Map<string, Promise<boolean>>;

/** Whether the author of a comment may ask the reporter a question. */
export async function isTrustedAuthor(env: AppEnv, deps: Deps, comment: GitHubComment, cache: TrustCache): Promise<boolean> {
  const login = (comment.user?.login ?? "").trim();
  if (!login) return false;
  if (comment.user?.type === "Bot") {
    if (comment.performed_via_github_app?.id === Number(env.GITHUB_APP_ID)) return false;
    return botLogins(env).has(login.toLowerCase());
  }
  if (comment.user?.type !== "User") return false;
  const key = login.toLowerCase();
  let known = cache.get(key);
  if (!known) {
    known = collaboratorRole(env, deps, login).then((role) => role !== null && WRITE_ROLES.has(role), () => false);
    cache.set(key, known);
  }
  return known;
}

/** Reads the new and edited comments of an open issue and keeps the table of questions in step. Throws when GitHub fails. */
export async function readQuestions(
  env: AppEnv,
  deps: Deps,
  number: number,
  readAt: number | null,
  nowSeconds: number,
  cache: TrustCache,
) {
  const comments = await listIssueComments(env, deps, number, readAt === null ? null : readAt - OVERLAP_SECONDS);
  const stored = new Set(
    (await env.DB.prepare("SELECT comment_id FROM questions WHERE issue_number = ?").bind(number).all<{ comment_id: number }>()).results.map(
      (row) => row.comment_id,
    ),
  );
  const writes: D1PreparedStatement[] = [];
  for (const comment of comments) {
    const text = questionOf(comment.body);
    const created = Date.parse(comment.created_at ?? "");
    if (text !== null && Number.isFinite(created) && (await isTrustedAuthor(env, deps, comment, cache))) {
      writes.push(
        env.DB.prepare(
          "INSERT INTO questions (comment_id, issue_number, text, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (comment_id) DO UPDATE SET text = excluded.text",
        ).bind(comment.id, number, text, Math.floor(created / 1000)),
      );
    } else if (stored.has(comment.id)) {
      writes.push(env.DB.prepare("DELETE FROM questions WHERE comment_id = ?").bind(comment.id));
    }
  }
  writes.push(env.DB.prepare("UPDATE issues SET comments_read_at = ? WHERE number = ?").bind(nowSeconds, number));
  await env.DB.batch(writes);
}

/** Whether a stored question may be shown to the reporter of a report, and answered by them: it came after the report, and the issue is open. */
export const eligibleQuestion = (question: { at: number }, report: { createdAt: number }, issueStatus: string | undefined) =>
  issueStatus === "open" && question.at >= report.createdAt;

/** The digest of a question text that the app and the Worker both compute. */
export const questionDigest = (text: string) => sha256Hex(text);

/** Asks GitHub whether a stored question still stands, and keeps the table in step: its text now, or null when it is gone or its author is not trusted. Throws when GitHub fails. */
export async function confirmQuestion(env: AppEnv, deps: Deps, row: { comment_id: number; text: string }, cache: TrustCache): Promise<string | null> {
  const comment = await getIssueComment(env, deps, row.comment_id);
  const text = comment && questionOf(comment.body);
  if (comment && text && (await isTrustedAuthor(env, deps, comment, cache))) {
    if (text !== row.text) await env.DB.prepare("UPDATE questions SET text = ? WHERE comment_id = ?").bind(text, row.comment_id).run();
    return text;
  }
  await env.DB.prepare("DELETE FROM questions WHERE comment_id = ?").bind(row.comment_id).run();
  return null;
}

/** Asks GitHub again about the questions that the status answer can serve. A deleted comment never shows in a list of new comments. */
export async function recheckQuestions(env: AppEnv, deps: Deps, number: number, cache: TrustCache) {
  const stored = await env.DB.prepare(
    "SELECT comment_id, text FROM questions WHERE issue_number = ? ORDER BY created_at DESC, comment_id DESC LIMIT ?",
  )
    .bind(number, RECHECK)
    .all<{ comment_id: number; text: string }>();
  await Promise.all(
    stored.results.map(async (row) => {
      try {
        await confirmQuestion(env, deps, row, cache);
      } catch {
        // Keep the row. The next refresh asks again.
      }
    }),
  );
}
