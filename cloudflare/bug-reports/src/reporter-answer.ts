import { json, readCapped, sha256, sha256Hex, tooMany } from "./common";
import { DRY_RUN_ISSUE_BASE, isDryRun } from "./dry-run";
import type { AppEnv, Deps } from "./env";
import { createComment } from "./github";
import { rateKeyOf } from "./ip";
import { answerComment } from "./issue-text";
import { WINDOW_SECONDS } from "./limits";
import { homeUserNames, redact } from "./redact";
import { ANSWER_BODY_LIMIT, answerSchema } from "./schema";

export const PER_INSTALL_ANSWER_LIMIT = 10;
const IN_FLIGHT_RETRY_SECONDS = 30;
/** `comment_id` of an answer that GitHub accepted without a comment id. A set `comment_id` marks the answer as posted. */
const NO_COMMENT_ID = 0;

/** A reservation that GitHub never confirmed. After this long the request has surely ended, so the answer may go again. */
const STALE_RESERVATION_SECONDS = 120;

interface AnswerRow {
  install_hash: string;
  comment_id: number | null;
  created_at: number;
}

const existingAnswer = (env: AppEnv, answerId: string) =>
  env.DB.prepare("SELECT install_hash, comment_id, created_at FROM answers WHERE answer_id = ?").bind(answerId).first<AnswerRow>();

function repeatOf(row: AnswerRow, installHash: string) {
  if (row.install_hash !== installHash) return json({ error: "No such report." }, 404);
  if (row.comment_id !== null) return json({ ok: true });
  return tooMany(IN_FLIGHT_RETRY_SECONDS, "This answer is still being sent. Try again soon.");
}

async function limitRetryAfter(env: AppEnv, installHash: string, nowSeconds: number) {
  const row = await env.DB.prepare("SELECT COUNT(*) AS count, MIN(created_at) AS oldest FROM answers WHERE install_hash = ? AND created_at > ?")
    .bind(installHash, nowSeconds - WINDOW_SECONDS)
    .first<{ count: number; oldest: number | null }>();
  if (Number(row?.count ?? 0) < PER_INSTALL_ANSWER_LIMIT) return null;
  return Math.max(1, (row?.oldest ?? nowSeconds) + WINDOW_SECONDS - nowSeconds);
}

export async function handleAnswer(request: Request, env: AppEnv, deps: Deps): Promise<Response> {
  if (env.REPORTS_PAUSED === "true") return json({ error: "Answers are paused. Try again later." }, 503);

  const ip = rateKeyOf(request.headers.get("cf-connecting-ip") || "unknown");
  if (!(await env.REPORT_LIMITER.limit({ key: ip })).success) return tooMany(60);

  const body = await readCapped(request, ANSWER_BODY_LIMIT);
  if (body === null) return json({ error: "The request is too large." }, 413);
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    return json({ error: "The request is not valid JSON." }, 400);
  }
  const parsed = answerSchema.safeParse(raw);
  if (!parsed.success) return json({ error: "The request is missing a field or has a field that is too long." }, 400);
  const { installId, id, answerId, text } = parsed.data;
  const questionId = Number(parsed.data.question);

  const nowSeconds = Math.floor(deps.now() / 1000);
  const installHash = await sha256(installId);

  const earlier = await existingAnswer(env, answerId);
  if (earlier) {
    const stale = earlier.install_hash === installHash && earlier.comment_id === null && nowSeconds - earlier.created_at > STALE_RESERVATION_SECONDS;
    if (!stale) return repeatOf(earlier, installHash);
    await env.DB.prepare("DELETE FROM answers WHERE answer_id = ? AND comment_id IS NULL").bind(answerId).run();
  }

  const retryAfter = await limitRetryAfter(env, installHash, nowSeconds);
  if (retryAfter !== null) return tooMany(retryAfter, "Too many answers. Try again later.");

  const report = await env.DB.prepare("SELECT issue_number FROM reports WHERE id = ? AND install_hash = ? AND issue_number IS NOT NULL")
    .bind(id, installHash)
    .first<{ issue_number: number }>();
  if (!report) return json({ error: "No such report." }, 404);
  const issueNumber = report.issue_number;

  const asked = Number.isSafeInteger(questionId)
    ? await env.DB.prepare("SELECT comment_id FROM questions WHERE comment_id = ? AND issue_number = ?").bind(questionId, issueNumber).first()
    : null;
  if (!asked) return json({ error: "No such question." }, 404);

  const issue = await env.DB.prepare("SELECT status FROM issues WHERE number = ?").bind(issueNumber).first<{ status: string }>();
  if (issue?.status !== "open") return json({ error: "This report is closed." }, 409);

  const clean = redact(text, { installId, userNames: homeUserNames([text]) });

  const since = nowSeconds - WINDOW_SECONDS;
  const reserved = await env.DB.prepare(
    `INSERT OR IGNORE INTO answers (answer_id, install_hash, report_id, question_id, comment_id, created_at)
     SELECT ?, ?, ?, ?, NULL, ?
     WHERE (SELECT COUNT(*) FROM answers WHERE install_hash = ? AND created_at > ?) < ?`,
  )
    .bind(answerId, installHash, id, questionId, nowSeconds, installHash, since, PER_INSTALL_ANSWER_LIMIT)
    .run();
  if (reserved.meta.changes === 0) {
    const raced = await existingAnswer(env, answerId);
    if (raced) return repeatOf(raced, installHash);
    return tooMany((await limitRetryAfter(env, installHash, nowSeconds)) ?? 1, "Too many answers. Try again later.");
  }

  let commentId: number;
  try {
    if (isDryRun(env)) {
      commentId = DRY_RUN_ISSUE_BASE + (Number.parseInt((await sha256Hex(answerId)).slice(0, 5), 16) % 1_000_000);
    } else {
      const body = answerComment(answerId, env.GITHUB_REPOSITORY, issueNumber, String(questionId), clean);
      commentId = (await createComment(env, deps, issueNumber, body)) ?? NO_COMMENT_ID;
    }
  } catch (error) {
    console.error("github failed", (error as { status?: unknown }).status ?? "unreachable");
    await env.DB.prepare("DELETE FROM answers WHERE answer_id = ?").bind(answerId).run();
    return json({ error: "The answer could not be sent. Try again later." }, 502);
  }

  await env.DB.prepare("UPDATE answers SET comment_id = ? WHERE answer_id = ?").bind(commentId, answerId).run();
  return json({ ok: true });
}
