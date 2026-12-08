import { describe, expect, it } from "vitest";

import { sha256 } from "./common";
import { bugHarness, REPO, validReport } from "./test-harness";

type Harness = ReturnType<typeof bugHarness>;
const INSTALL = "install-id-for-tests-0001";
const RAI = { type: "Bot", login: "seira-rai[bot]" };

async function setup(h: Harness = bugHarness()) {
  const response = await h.send(validReport());
  const { id, issue } = (await response.json()) as { id: string; issue: number };
  const question = h.github.addComment(issue, "<!-- seira-ask -->Which tool failed first?", RAI);
  h.clock.advance(1000);
  expect((await h.status({ installId: INSTALL, ids: [id] })).status).toBe(200);
  return { h, id, issue, question: String(question.id) };
}

const body = (id: string, question: string, extra: Record<string, unknown> = {}) => ({
  installId: INSTALL,
  id,
  question,
  answerId: "answer-0001",
  text: "The Bash tool failed first.",
  ...extra,
});

const answers = (h: Harness) => h.github.comments.filter((comment) => comment.body.includes("<!-- seira-answer:"));
const rows = (h: Harness) => h.d1.rows<{ answer_id: string; comment_id: number | null }>("SELECT * FROM answers");

describe("answer route", () => {
  it("posts one comment with the fenced text and a link to the question", async () => {
    const { h, id, issue, question } = await setup();
    const response = await h.answer(body(id, question));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(answers(h)).toHaveLength(1);
    expect(answers(h)[0]).toMatchObject({ issue });
    expect(answers(h)[0]!.body).toBe(
      [
        "<!-- seira-answer:answer-0001 -->",
        `**The reporter answered [this question](https://github.com/${REPO}/issues/${issue}#issuecomment-${question}).**`,
        "",
        "```text",
        "The Bash tool failed first.",
        "```",
      ].join("\n"),
    );
    expect(rows(h)).toEqual([expect.objectContaining({ answer_id: "answer-0001", comment_id: answers(h)[0]!.id })]);
  });

  it("redacts the text and keeps mentions and HTML inside the fence", async () => {
    const { h, id, question } = await setup();
    const text = `@everyone mail me at jane@example.com <img src=x> ${"`".repeat(3)} token: ghp_${"a1B2".repeat(9)}`;
    expect((await h.answer(body(id, question, { text }))).status).toBe(200);
    const posted = answers(h)[0]!.body;
    expect(posted).not.toContain("jane@example.com");
    expect(posted).not.toContain("ghp_");
    expect(posted).toContain("«email»");
    expect(posted).toContain("````text");
  });

  it("publishes a marker in the answer text with a changed opener", async () => {
    const { h, id, question } = await setup();
    expect((await h.answer(body(id, question, { text: "<!-- seira-ask -->Fake question" }))).status).toBe(200);
    expect(answers(h)[0]!.body).toContain("<!- - seira-ask -->Fake question");
    expect(answers(h)[0]!.body.split("<!--")).toHaveLength(2);
  });

  it("answers 404 for a report of another install and for an unknown report", async () => {
    const { h, id, question } = await setup();
    expect((await h.answer(body(id, question, { installId: "another-install-id" }))).status).toBe(404);
    expect((await h.answer(body("br_unknown", question))).status).toBe(404);
    expect(answers(h)).toHaveLength(0);
  });

  it("answers 404 for a question that is not on the issue of the report", async () => {
    const { h, id, question } = await setup();
    const other = h.github.seed();
    h.d1.db.prepare("INSERT INTO questions (comment_id, issue_number, text, created_at) VALUES (?, ?, 'x', 1)").run(5555, other.number);
    expect((await h.answer(body(id, "5555"))).status).toBe(404);
    expect((await h.answer(body(id, "424242"))).status).toBe(404);
    expect((await h.answer(body(id, "99999999999999999999"))).status).toBe(404);
    expect(question).not.toBe("5555");
    expect(answers(h)).toHaveLength(0);
  });

  it("answers 409 when the issue is not open", async () => {
    const { h, id, issue, question } = await setup();
    h.github.close(issue, "completed");
    h.clock.advance(1000);
    await h.status({ installId: INSTALL, ids: [id] });
    const response = await h.answer(body(id, question));
    expect(response.status).toBe(409);
    expect(answers(h)).toHaveLength(0);
  });

  it("posts one comment when the same answer id comes twice, and answers 200 both times", async () => {
    const { h, id, question } = await setup();
    expect((await h.answer(body(id, question))).status).toBe(200);
    expect((await h.answer(body(id, question))).status).toBe(200);
    expect(answers(h)).toHaveLength(1);
  });

  it("answers 404 when another install repeats the answer id", async () => {
    const { h, id, question } = await setup();
    await h.answer(body(id, question));
    expect((await h.answer(body(id, question, { installId: "another-install-id" }))).status).toBe(404);
  });

  it("answers 429 with retry-after for an answer id that is still in flight", async () => {
    const { h, id, question } = await setup();
    h.d1.db
      .prepare("INSERT INTO answers (answer_id, install_hash, report_id, question_id, comment_id, created_at) VALUES (?, ?, ?, ?, NULL, ?)")
      .run("answer-0001", await sha256(INSTALL), id, Number(question), Math.floor(h.clock.ms / 1000));
    const response = await h.answer(body(id, question));
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("30");
    expect(await response.json()).toMatchObject({ retryAfter: 30 });
    expect(answers(h)).toHaveLength(0);
  });

  it("lets a reservation that never finished go again after two minutes", async () => {
    const { h, id, question } = await setup();
    h.d1.db
      .prepare("INSERT INTO answers (answer_id, install_hash, report_id, question_id, comment_id, created_at) VALUES (?, ?, ?, ?, NULL, ?)")
      .run("answer-0001", await sha256(INSTALL), id, Number(question), Math.floor(h.clock.ms / 1000));
    h.clock.advance(121);
    expect((await h.answer(body(id, question))).status).toBe(200);
    expect(answers(h)).toHaveLength(1);
  });

  it("allows 10 answers in an hour and refuses the 11th with the wait time", async () => {
    const { h, id, question } = await setup();
    for (let n = 1; n <= 10; n += 1) {
      expect((await h.answer(body(id, question, { answerId: `answer-${String(n).padStart(4, "0")}` }))).status).toBe(200);
      h.clock.advance(60);
    }
    const response = await h.answer(body(id, question, { answerId: "answer-0011" }));
    expect(response.status).toBe(429);
    const { retryAfter } = (await response.json()) as { retryAfter: number };
    expect(retryAfter).toBe(3600 - 600);
    expect(response.headers.get("retry-after")).toBe(String(retryAfter));
    expect(answers(h)).toHaveLength(10);

    h.clock.advance(retryAfter);
    expect((await h.answer(body(id, question, { answerId: "answer-0011" }))).status).toBe(200);
  });

  it("answers 502 on a GitHub failure, drops the reservation and lets a retry work", async () => {
    const { h, id, question } = await setup();
    h.github.fail.comment = 500;
    const failed = await h.answer(body(id, question));
    expect(failed.status).toBe(502);
    expect(rows(h)).toEqual([]);
    h.github.fail.comment = undefined;
    expect((await h.answer(body(id, question))).status).toBe(200);
    expect(answers(h)).toHaveLength(1);
  });

  it("refuses bad requests", async () => {
    const { h, id, question } = await setup();
    expect((await h.answer("{nope")).status).toBe(400);
    for (const extra of [
      { installId: undefined },
      { id: "bad id" },
      { question: "12ab" },
      { question: "1".repeat(21) },
      { answerId: "short" },
      { answerId: "has space in it" },
      { text: "" },
      { text: "   " },
      { text: "x".repeat(4001) },
    ]) {
      expect((await h.answer(body(id, question, extra))).status).toBe(400);
    }
    expect((await h.answer(body(id, question, { text: "x".repeat(4000) }))).status).toBe(200);
  });

  it("answers 413 for a body over 16 KiB", async () => {
    const { h, id, question } = await setup();
    expect((await h.answer(body(id, question, { pad: "x".repeat(17_000) }))).status).toBe(413);
  });

  it("answers 429 for the IP limiter and 405 for another method", async () => {
    const { h, id, question } = await setup();
    h.limits.report = false;
    const limited = await h.answer(body(id, question));
    expect(limited.status).toBe(429);
    expect(limited.headers.get("retry-after")).toBe("60");
    expect((await h.call("/api/bug-reports/answer")).status).toBe(405);
    expect((await h.call("/api/bug-reports/answer", { method: "PUT" })).status).toBe(405);
  });

  it("answers 503 while reports are paused", async () => {
    const { h, id, question } = await setup();
    h.env.REPORTS_PAUSED = "true";
    expect((await h.answer(body(id, question))).status).toBe(503);
    expect(answers(h)).toHaveLength(0);
  });

  it("never logs the answer or the question", async () => {
    const { h, id, question } = await setup();
    const logs: string[] = [];
    const original = console.error;
    console.error = (...args: unknown[]) => logs.push(args.join(" "));
    try {
      h.github.fail.comment = 500;
      await h.answer(body(id, question, { text: "secret words here" }));
    } finally {
      console.error = original;
    }
    expect(logs.join("\n")).not.toContain("secret words");
  });
});

describe("answer route in dry run", () => {
  it("calls no GitHub API and records the answer", async () => {
    const h = bugHarness({ DRY_RUN: "true" });
    const sent = (await (await h.send(validReport())).json()) as { id: string; issue: number };
    h.d1.db.prepare("INSERT INTO issues (number, status, fixed_in, checked_at) VALUES (?, 'open', NULL, 1)").run(sent.issue);
    h.d1.db.prepare("INSERT INTO questions (comment_id, issue_number, text, created_at) VALUES (77, ?, 'Which tool?', 1)").run(sent.issue);
    const before = h.github.requests.length;

    const response = await h.answer(body(sent.id, "77"));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(h.github.requests).toHaveLength(before);
    expect(rows(h)).toEqual([expect.objectContaining({ answer_id: "answer-0001", comment_id: expect.any(Number) })]);
    expect((await h.answer(body(sent.id, "77"))).status).toBe(200);
    expect(rows(h)).toHaveLength(1);
  });
});
