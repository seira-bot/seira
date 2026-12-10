import { describe, expect, it } from "vitest";

import { sha256, sha256Hex } from "./common";
import { bugHarness, REPO, validReport } from "./test-harness";

type Harness = ReturnType<typeof bugHarness>;
const INSTALL = "install-id-for-tests-0001";
const RAI = { type: "Bot", login: "seira-rai[bot]" };
const ASKED = "Which tool failed first?";
const ASKED_DIGEST = await sha256Hex(ASKED);

async function setup(h: Harness = bugHarness()) {
  const response = await h.send(validReport());
  const { id, issue } = (await response.json()) as { id: string; issue: number };
  const question = h.github.addComment(issue, `<!-- seira-ask -->${ASKED}`, RAI);
  h.clock.advance(1000);
  expect((await h.status({ installId: INSTALL, ids: [id] })).status).toBe(200);
  return { h, id, issue, question: String(question.id) };
}

const body = (id: string, question: string, extra: Record<string, unknown> = {}) => ({
  installId: INSTALL,
  id,
  question,
  questionDigest: ASKED_DIGEST,
  answerId: "answer-0001",
  text: "The Bash tool failed first.",
  ...extra,
});

/** Each racing request ends with 200 (the answer is delivered) or 429 (another request holds it), and one at least delivers. */
const expectOneWinner = (responses: Response[]) => {
  const statuses = responses.map((response) => response.status);
  expect(statuses.every((status) => status === 200 || status === 429)).toBe(true);
  expect(statuses).toContain(200);
};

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

  it("posts one comment when two sends of the same answer id arrive at once", async () => {
    const { h, id, question } = await setup();
    const both = await Promise.all([h.answer(body(id, question)), h.answer(body(id, question))]);
    expectOneWinner(both);
    expect(answers(h)).toHaveLength(1);
    expect(rows(h)).toHaveLength(1);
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

  it("answers 502 on a clear GitHub refusal, drops the reservation and lets a retry work", async () => {
    const { h, id, question } = await setup();
    h.github.fail.comment = 403;
    const failed = await h.answer(body(id, question));
    expect(failed.status).toBe(502);
    expect(rows(h)).toEqual([]);
    h.github.fail.comment = undefined;
    expect((await h.answer(body(id, question))).status).toBe(200);
    expect(answers(h)).toHaveLength(1);
  });

  describe("after a delivery that may have been accepted", () => {
    const lost = async () => {
      const ready = await setup();
      ready.h.github.fail.commentAfter = 500;
      expect((await ready.h.answer(body(ready.id, ready.question))).status).toBe(502);
      ready.h.github.fail.commentAfter = undefined;
      expect(answers(ready.h)).toHaveLength(1);
      expect(rows(ready.h)).toEqual([expect.objectContaining({ answer_id: "answer-0001", comment_id: null })]);
      return ready;
    };

    it("keeps the reservation and posts nothing while the first request may still end", async () => {
      const { h, id, question } = await lost();
      const again = await h.answer(body(id, question));
      expect(again.status).toBe(429);
      expect(answers(h)).toHaveLength(1);
    });

    it("finds the comment by its marker, records it, and posts no second comment", async () => {
      const { h, id, question } = await lost();
      h.clock.advance(121);
      expect((await h.answer(body(id, question))).status).toBe(200);
      expect(answers(h)).toHaveLength(1);
      expect(rows(h)).toEqual([expect.objectContaining({ comment_id: answers(h)[0]!.id })]);
      expect((await h.answer(body(id, question))).status).toBe(200);
      expect(answers(h)).toHaveLength(1);
    });

    it("also finds the comment after a timeout that hid the answer of GitHub", async () => {
      const { h, id, question } = await setup();
      h.github.fail.commentAfter = "throw";
      expect((await h.answer(body(id, question))).status).toBe(502);
      h.github.fail.commentAfter = undefined;
      h.clock.advance(121);
      expect((await h.answer(body(id, question))).status).toBe(200);
      expect(answers(h)).toHaveLength(1);
    });

    it("posts one comment when two retries of the same answer id race a reconcile", async () => {
      const { h, id, question } = await lost();
      h.clock.advance(121);
      const both = await Promise.all([h.answer(body(id, question)), h.answer(body(id, question))]);
      expectOneWinner(both);
      expect(answers(h)).toHaveLength(1);
      expect(rows(h)).toEqual([expect.objectContaining({ comment_id: answers(h)[0]!.id })]);
    });

    it("posts one comment when GitHub never held the comment and two retries come at once", async () => {
      const { h, id, question } = await setup();
      h.github.fail.comment = 500;
      expect((await h.answer(body(id, question))).status).toBe(502);
      h.github.fail.comment = undefined;
      expect(answers(h)).toHaveLength(0);
      expect(rows(h)).toEqual([expect.objectContaining({ comment_id: null })]);
      h.clock.advance(121);
      const both = await Promise.all([h.answer(body(id, question)), h.answer(body(id, question))]);
      expectOneWinner(both);
      expect(answers(h)).toHaveLength(1);
      expect(rows(h)).toHaveLength(1);
    });

    it("keeps one record and one id through an uncertain completion and three retries", async () => {
      const { h, id, question } = await lost();
      h.clock.advance(121);
      const all = await Promise.all([1, 2, 3].map(() => h.answer(body(id, question))));
      expectOneWinner(all);
      expect(answers(h)).toHaveLength(1);
      expect(rows(h)).toEqual([expect.objectContaining({ answer_id: "answer-0001", comment_id: answers(h)[0]!.id })]);
    });

    it("does not repeat when it cannot tell whether GitHub holds the comment", async () => {
      const { h, id, question } = await lost();
      h.clock.advance(121);
      h.github.fail.listComments = 500;
      const unsure = await h.answer(body(id, question));
      expect(unsure.status).toBe(429);
      expect(answers(h)).toHaveLength(1);
      expect(rows(h)).toEqual([expect.objectContaining({ comment_id: null })]);
      h.github.fail.listComments = undefined;
      expect((await h.answer(body(id, question))).status).toBe(429);
      h.clock.advance(121);
      expect((await h.answer(body(id, question))).status).toBe(200);
      expect(answers(h)).toHaveLength(1);
    });

    it("gives every GitHub request an abort signal, so a hanging request ends", async () => {
      const { h, id, question } = await setup();
      expect((await h.answer(body(id, question))).status).toBe(200);
      expect(h.github.apiCalls().length).toBeGreaterThan(0);
      expect([...h.github.apiCalls(), ...h.github.tokenRequests()].every((request) => request.hasSignal)).toBe(true);
    });

    it("keeps the record as uncertain when the post times out before GitHub took it", async () => {
      const { h, id, question } = await setup();
      h.github.fail.comment = "hang";
      expect((await h.answer(body(id, question))).status).toBe(502);
      h.github.fail.comment = undefined;
      expect(rows(h)).toEqual([expect.objectContaining({ answer_id: "answer-0001", comment_id: null })]);
      expect((await h.answer(body(id, question))).status).toBe(429);
      h.clock.advance(121);
      expect((await h.answer(body(id, question))).status).toBe(200);
      expect(answers(h)).toHaveLength(1);
    });

    it("posts no duplicate after a timeout that hid an accepted comment", async () => {
      const { h, id, question } = await setup();
      h.github.fail.commentAfter = "hang";
      expect((await h.answer(body(id, question))).status).toBe(502);
      h.github.fail.commentAfter = undefined;
      expect(rows(h)).toEqual([expect.objectContaining({ comment_id: null })]);
      h.clock.advance(121);
      expect((await h.answer(body(id, question))).status).toBe(200);
      expect(answers(h)).toHaveLength(1);
      expect(rows(h)).toEqual([expect.objectContaining({ comment_id: answers(h)[0]!.id })]);
    });

    it("refuses a takeover whose report or question differs from the stored record, and keeps the record", async () => {
      const { h, id, issue, question } = await lost();
      const other = h.github.addComment(issue, `<!-- seira-ask -->${ASKED}`, RAI);
      const before = h.d1.rows("SELECT * FROM answers");
      h.clock.advance(121);
      const response = await h.answer(body(id, String(other.id)));
      expect(response.status).toBe(409);
      expect(h.d1.rows("SELECT * FROM answers")).toEqual(before);
      expect(answers(h)).toHaveLength(1);
      expect((await h.answer(body(id, question))).status).toBe(200);
      expect(answers(h)).toHaveLength(1);
    });

    it("applies the per-install limit to a takeover", async () => {
      const { h, id, question } = await lost();
      const install = await sha256(INSTALL);
      const now = Math.floor(h.clock.ms / 1000);
      h.clock.advance(121);
      for (let n = 0; n < 10; n += 1) {
        h.d1.db
          .prepare("INSERT INTO answers (answer_id, install_hash, report_id, question_id, comment_id, created_at) VALUES (?, ?, ?, ?, ?, ?)")
          .run(`other-${n}`, install, id, Number(question), 5000 + n, now + 100);
      }
      const response = await h.answer(body(id, question));
      expect(response.status).toBe(429);
      expect(rows(h).find((row) => row.answer_id === "answer-0001")).toMatchObject({ comment_id: null });
    });

    it("posts one comment when slow calls before the post let a retry take the record over", async () => {
      const { h, id, question } = await setup();
      let slow = true;
      let second: Response | undefined;
      h.github.onRequest(async (request) => {
        if (!slow || request.method !== "GET") return;
        slow = false;
        h.clock.advance(125);
        second = await h.answer(body(id, question));
      });
      const first = await h.answer(body(id, question));
      expect(second?.status).toBe(200);
      expect(first.status).toBe(429);
      expect(answers(h)).toHaveLength(1);
      expect(rows(h)).toEqual([expect.objectContaining({ comment_id: answers(h)[0]!.id })]);
    });

    it("does not post when another request holds the record at the moment of the send", async () => {
      const { h, id, question } = await setup();
      let taken = false;
      h.github.onRequest((request) => {
        if (taken || request.method !== "GET") return;
        taken = true;
        h.d1.db.prepare("UPDATE answers SET owner = 'another-request' WHERE answer_id = 'answer-0001'").run();
      });
      expect((await h.answer(body(id, question))).status).toBe(429);
      expect(answers(h)).toHaveLength(0);
      expect(rows(h)).toEqual([expect.objectContaining({ answer_id: "answer-0001", comment_id: null })]);
    });

    it("skips the post after the total deadline and keeps the record", async () => {
      const { h, id, question } = await setup();
      let slow = true;
      h.github.onRequest((request) => {
        if (!slow || request.method !== "GET") return;
        slow = false;
        h.clock.advance(85);
      });
      expect((await h.answer(body(id, question))).status).toBe(429);
      expect(answers(h)).toHaveLength(0);
      expect(rows(h)).toEqual([expect.objectContaining({ answer_id: "answer-0001", comment_id: null })]);
    });

    it("confirms the hold again before the send that follows a refused token", async () => {
      const { h, id, question } = await setup();
      let first = true;
      h.github.onRequest((request) => {
        if (!first || request.method !== "POST" || !request.path.endsWith("/comments")) return;
        first = false;
        h.github.revokeTokens();
        h.d1.db.prepare("UPDATE answers SET owner = 'another-request' WHERE answer_id = 'answer-0001'").run();
      });
      expect((await h.answer(body(id, question))).status).toBe(429);
      expect(answers(h)).toHaveLength(0);
    });

    it("lets one of two parallel takeovers and new answers pass at the limit, never more than 10 records", async () => {
      const { h, id, question } = await setup();
      const install = await sha256(INSTALL);
      const now = Math.floor(h.clock.ms / 1000);
      const insert = h.d1.db.prepare("INSERT INTO answers (answer_id, install_hash, report_id, question_id, comment_id, created_at, owner) VALUES (?, ?, ?, ?, ?, ?, ?)");
      insert.run("answer-0001", install, id, Number(question), null, now, "gone");
      for (let n = 0; n < 8; n += 1) insert.run(`other-${n}`, install, id, Number(question), 5000 + n, now + 130, null);
      h.clock.advance(125);
      const results = await Promise.all([
        h.answer(body(id, question)),
        h.answer(body(id, question, { answerId: "answer-0002" })),
        h.answer(body(id, question, { answerId: "answer-0003" })),
      ]);
      expect(results.map((response) => response.status).filter((status) => status === 200).length).toBeGreaterThanOrEqual(1);
      expect(rows(h).length).toBeLessThanOrEqual(10);
    });

    it("posts again when the whole issue holds no comment with the marker", async () => {
      const { h, id, issue, question } = await setup();
      h.d1.db
        .prepare("INSERT INTO answers (answer_id, install_hash, report_id, question_id, comment_id, created_at) VALUES (?, ?, ?, ?, NULL, ?)")
        .run("answer-0001", await sha256(INSTALL), id, Number(question), Math.floor(h.clock.ms / 1000));
      h.clock.advance(121);
      h.github.addComment(issue, "<!-- seira-answer:answer-0001 -->\nforged by somebody else", { type: "User", login: "someone" });
      expect((await h.answer(body(id, question))).status).toBe(200);
      expect(answers(h).filter((comment) => comment.user?.login === "seira-bug-reports[bot]")).toHaveLength(1);
    });
  });

  it("refuses a question that changed since the reporter read it", async () => {
    const { h, id, question } = await setup();
    const comment = h.github.comments.find((entry) => String(entry.id) === question)!;
    comment.body = "<!-- seira-ask -->Which tool failed second?";
    comment.updated_at = new Date(h.clock.ms + 1000).toISOString();
    h.clock.advance(2000);
    const response = await h.answer(body(id, question));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ changed: true });
    expect(answers(h)).toHaveLength(0);
    expect((await h.answer(body(id, question, { questionDigest: await sha256Hex("Which tool failed second?") }))).status).toBe(200);
  });

  it("refuses a question that the team withdrew", async () => {
    const { h, id, question } = await setup();
    h.github.comments.splice(h.github.comments.findIndex((entry) => String(entry.id) === question), 1);
    expect((await h.answer(body(id, question))).status).toBe(404);
    expect(answers(h)).toHaveLength(0);
  });

  it("refuses a question that is older than the report, as the status answer does", async () => {
    const { h, id, question } = await setup();
    h.d1.db.prepare("UPDATE questions SET created_at = 1 WHERE comment_id = ?").run(Number(question));
    expect((await h.answer(body(id, question))).status).toBe(404);
    const status = (await (await h.status({ installId: INSTALL, ids: [id] })).json()) as { reports: Array<{ questions?: unknown[] }> };
    expect(status.reports[0]!.questions).toBeUndefined();
    expect(answers(h)).toHaveLength(0);
  });

  it("refuses an answer without the digest of the question", async () => {
    const { h, id, question } = await setup();
    expect((await h.answer(body(id, question, { questionDigest: undefined }))).status).toBe(400);
    expect((await h.answer(body(id, question, { questionDigest: "0".repeat(64) }))).status).toBe(409);
    expect(answers(h)).toHaveLength(0);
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
    h.d1.db.prepare("INSERT INTO questions (comment_id, issue_number, text, created_at) VALUES (77, ?, 'Which tool?', ?)").run(sent.issue, Math.floor(h.clock.ms / 1000) + 1);
    const before = h.github.requests.length;

    const asked = { questionDigest: await sha256Hex("Which tool?") };
    const response = await h.answer(body(sent.id, "77", asked));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ ok: true });
    expect(h.github.requests).toHaveLength(before);
    expect(rows(h)).toEqual([expect.objectContaining({ answer_id: "answer-0001", comment_id: expect.any(Number) })]);
    expect((await h.answer(body(sent.id, "77", asked))).status).toBe(200);
    expect(rows(h)).toHaveLength(1);
  });
});
