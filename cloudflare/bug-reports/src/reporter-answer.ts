import { json, readCapped, sha256, sha256Hex, tooMany } from "./common";
import { DRY_RUN_ISSUE_BASE, isDryRun } from "./dry-run";
import type { AppEnv, Deps } from "./env";
import { createComment, findIssueComment } from "./github";
import { rateKeyOf } from "./ip";
import { answerComment, answerMarker } from "./issue-text";
import { WINDOW_SECONDS } from "./limits";
import { confirmQuestion, eligibleQuestion, questionDigest } from "./questions";
import { homeUserNames, redact } from "./redact";
import { ANSWER_BODY_LIMIT, answerSchema } from "./schema";

export const PER_INSTALL_ANSWER_LIMIT = 10;
const IN_FLIGHT_RETRY_SECONDS = 30;
/** `comment_id` of an answer that GitHub accepted without a comment id. A set `comment_id` marks the answer as posted. */
const NO_COMMENT_ID = 0;

/** A request skips the post when it already ran this long: the post then ends before a reservation turns stale. */
const POST_DEADLINE_SECONDS = 80;

class HoldLost extends Error {}

/** A reservation that GitHub never confirmed. After this long the request has surely ended, so the answer may go again. */
const STALE_RESERVATION_SECONDS = 120;

interface AnswerRow {
  install_hash: string;
  report_id: string;
  question_id: number;
  comment_id: number | null;
  created_at: number;
  owner: string | null;
}

const existingAnswer = (env: AppEnv, answerId: string) =>
  env.DB.prepare("SELECT install_hash, report_id, question_id, comment_id, created_at, owner FROM answers WHERE answer_id = ?").bind(answerId).first<AnswerRow>();

function repeatOf(row: AnswerRow, installHash: string) {
  if (row.install_hash !== installHash) return json({ error: "No such report." }, 404);
  if (row.comment_id !== null) return json({ ok: true });
  return tooMany(IN_FLIGHT_RETRY_SECONDS, "This answer is still being sent. Try again soon.");
}

/** `except` leaves one answer id out of the count: a takeover does not count its own record. */
async function limitRetryAfter(env: AppEnv, installHash: string, nowSeconds: number, except = "") {
  const row = await env.DB.prepare("SELECT COUNT(*) AS count, MIN(created_at) AS oldest FROM answers WHERE install_hash = ? AND created_at > ? AND answer_id <> ?")
    .bind(installHash, nowSeconds - WINDOW_SECONDS, except)
    .first<{ count: number; oldest: number | null }>();
  if (Number(row?.count ?? 0) < PER_INSTALL_ANSWER_LIMIT) return null;
  return Math.max(1, (row?.oldest ?? nowSeconds) + WINDOW_SECONDS - nowSeconds);
}

/** The comment id of an answer that GitHub already holds, null when the whole issue holds none, "unknown" when that cannot be told. */
async function deliveredComment(env: AppEnv, deps: Deps, issueNumber: number, answerId: string): Promise<number | null | "unknown"> {
  if (isDryRun(env)) return null;
  const marker = answerMarker(answerId);
  try {
    const found = await findIssueComment(
      env,
      deps,
      issueNumber,
      (comment) => comment.performed_via_github_app?.id === Number(env.GITHUB_APP_ID) && (comment.body ?? "").trimStart().startsWith(marker),
    );
    if (found === "incomplete") return "unknown";
    return found === null ? null : found.id;
  } catch {
    return "unknown";
  }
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

  const startedMs = deps.now();
  const nowSeconds = Math.floor(startedMs / 1000);
  const installHash = await sha256(installId);

  const report = await env.DB.prepare("SELECT issue_number, created_at FROM reports WHERE id = ? AND install_hash = ? AND issue_number IS NOT NULL")
    .bind(id, installHash)
    .first<{ issue_number: number; created_at: number }>();
  if (!report) return json({ error: "No such report." }, 404);
  const issueNumber = report.issue_number;

  // One request holds the record of an answer id at a time: it posts, reconciles, and completes it. The holder is `owner`.
  const owner = crypto.randomUUID();
  let held = false;
  const earlier = await existingAnswer(env, answerId);
  if (earlier) {
    if (earlier.install_hash !== installHash) return json({ error: "No such report." }, 404);
    if (earlier.comment_id !== null) return json({ ok: true });
    if (nowSeconds - earlier.created_at <= STALE_RESERVATION_SECONDS) return tooMany(IN_FLIGHT_RETRY_SECONDS, "This answer is still being sent. Try again soon.");
    if (earlier.report_id !== id || earlier.question_id !== questionId) return json({ error: "This answer id belongs to another answer." }, 409);
    // One conditional update takes the record over and checks the limit, so parallel takeovers and new answers cannot pass it together.
    // The record of this answer does not count against itself.
    const took = await env.DB.prepare(
      `UPDATE answers SET owner = ?, created_at = ?
       WHERE answer_id = ? AND comment_id IS NULL AND owner IS ? AND created_at = ?
         AND (SELECT COUNT(*) FROM answers WHERE install_hash = ? AND created_at > ? AND answer_id <> ?) < ?`,
    )
      .bind(owner, nowSeconds, answerId, earlier.owner, earlier.created_at, installHash, nowSeconds - WINDOW_SECONDS, answerId, PER_INSTALL_ANSWER_LIMIT)
      .run();
    if (took.meta.changes === 0) {
      const overLimit = await limitRetryAfter(env, installHash, nowSeconds, answerId);
      return overLimit !== null ? tooMany(overLimit, "Too many answers. Try again later.") : tooMany(IN_FLIGHT_RETRY_SECONDS, "This answer is still being sent. Try again soon.");
    }
    held = true;
    const delivered = await deliveredComment(env, deps, issueNumber, answerId);
    if (delivered === "unknown") return tooMany(IN_FLIGHT_RETRY_SECONDS, "This answer could not be checked yet. Try again soon.");
    if (delivered !== null) {
      await env.DB.prepare("UPDATE answers SET comment_id = ? WHERE answer_id = ? AND owner = ?").bind(delivered, answerId, owner).run();
      return json({ ok: true });
    }
  }
  const release = () => (held ? env.DB.prepare("DELETE FROM answers WHERE answer_id = ? AND owner = ?").bind(answerId, owner).run() : Promise.resolve());

  const retryAfter = held ? null : await limitRetryAfter(env, installHash, nowSeconds);
  if (retryAfter !== null) return tooMany(retryAfter, "Too many answers. Try again later.");

  const questions = Number.isSafeInteger(questionId)
    ? await env.DB.prepare("SELECT comment_id, text, created_at FROM questions WHERE comment_id = ? AND issue_number = ?")
        .bind(questionId, issueNumber)
        .first<{ comment_id: number; text: string; created_at: number }>()
    : null;
  if (!questions) {
    await release();
    return json({ error: "No such question." }, 404);
  }

  const issue = await env.DB.prepare("SELECT status FROM issues WHERE number = ?").bind(issueNumber).first<{ status: string }>();
  if (!eligibleQuestion({ at: questions.created_at }, { createdAt: report.created_at }, issue?.status)) {
    await release();
    return issue?.status !== "open" ? json({ error: "This report is closed." }, 409) : json({ error: "No such question." }, 404);
  }

  let current = questions.text;
  if (!isDryRun(env)) {
    try {
      const live = await confirmQuestion(env, deps, questions, new Map());
      if (live === null) {
        await release();
        return json({ error: "No such question." }, 404);
      }
      current = live;
    } catch {
      await release();
      return json({ error: "The question could not be checked. Try again later." }, 502);
    }
  }
  if ((await questionDigest(current)) !== parsed.data.questionDigest) {
    await release();
    return json({ error: "This question changed. Read it again before you answer.", changed: true }, 409);
  }

  const clean = redact(text, { installId, userNames: homeUserNames([text]) });

  const since = nowSeconds - WINDOW_SECONDS;
  const reserved = held
    ? null
    : await env.DB.prepare(
        `INSERT OR IGNORE INTO answers (answer_id, install_hash, report_id, question_id, comment_id, created_at, owner)
         SELECT ?, ?, ?, ?, NULL, ?, ?
         WHERE (SELECT COUNT(*) FROM answers WHERE install_hash = ? AND created_at > ?) < ?`,
      )
        .bind(answerId, installHash, id, questionId, nowSeconds, owner, installHash, since, PER_INSTALL_ANSWER_LIMIT)
        .run();
  if (reserved !== null && reserved.meta.changes === 0) {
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
      // Before each send, confirm that this request still holds the record and still has time. A takeover may have begun during slow calls.
      const confirmHold = async () => {
        if (deps.now() - startedMs > POST_DEADLINE_SECONDS * 1000) throw new HoldLost();
        const kept = await env.DB.prepare("UPDATE answers SET created_at = ? WHERE answer_id = ? AND owner = ? AND comment_id IS NULL")
          .bind(Math.floor(deps.now() / 1000), answerId, owner)
          .run();
        if (kept.meta.changes === 0) throw new HoldLost();
      };
      commentId = (await createComment(env, deps, issueNumber, body, confirmHold)) ?? NO_COMMENT_ID;
    }
  } catch (error) {
    if (error instanceof HoldLost) return tooMany(IN_FLIGHT_RETRY_SECONDS, "This answer is still being sent. Try again soon.");
    const status = (error as { status?: unknown }).status;
    console.error("github failed", status ?? "unreachable");
    // GitHub refused the comment: nothing was posted, so the answer may go again. A timeout or a server error may hide an accepted comment:
    // the reservation stays, and a repeat first looks for the comment.
    if (typeof status === "number" && status >= 400 && status < 500) {
      await env.DB.prepare("DELETE FROM answers WHERE answer_id = ? AND owner = ?").bind(answerId, owner).run();
    }
    return json({ error: "The answer could not be sent. Try again later." }, 502);
  }

  await env.DB.prepare("UPDATE answers SET comment_id = ? WHERE answer_id = ? AND owner = ?").bind(commentId, answerId, owner).run();
  return json({ ok: true });
}
