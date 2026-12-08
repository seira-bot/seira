import { describe, expect, it } from "vitest";

import { DIAGNOSTICS, bugHarness, validReport } from "./test-harness";

type Harness = ReturnType<typeof bugHarness>;
const INSTALL = "install-id-for-tests-0001";
const RAI = { type: "Bot", login: "seira-rai[bot]" };
const ask = (text: string) => `<!-- seira-ask -->${text}<!-- /seira-ask -->\nThanks for the report.`;

interface Entry {
  id: string;
  status: string;
  fixedIn: string | null;
  questions?: Array<{ id: string; text: string; at: number }>;
}

async function fileReport(h: Harness, installId = INSTALL, extra: Record<string, unknown> = {}) {
  const response = await h.send(validReport({ installId, ...extra }));
  expect(response.status).toBe(201);
  const body = (await response.json()) as { id: string; issue: number };
  return { id: body.id, number: body.issue };
}

async function statusOf(h: Harness, ids: string[], installId = INSTALL) {
  const response = await h.status({ installId, ids });
  expect(response.status).toBe(200);
  return ((await response.json()) as { reports: Entry[] }).reports;
}

const seconds = (h: Harness) => Math.floor(h.clock.ms / 1000);

describe("questions in the status answer", () => {
  it("adds the question of a trusted bot on an open issue", async () => {
    const h = bugHarness();
    const report = await fileReport(h);
    h.clock.advance(10);
    const comment = h.github.addComment(report.number, ask("Which tool failed first?"), RAI);
    h.clock.advance(1000);
    expect(await statusOf(h, [report.id])).toEqual([
      { id: report.id, status: "received", fixedIn: null, questions: [{ id: String(comment.id), text: "Which tool failed first?", at: seconds(h) - 1000 }] },
    ]);
  });

  it("keeps the old shape when there is no question", async () => {
    const h = bugHarness();
    const report = await fileReport(h);
    h.github.addComment(report.number, "A plain comment", RAI);
    h.clock.advance(1000);
    const response = await h.status({ installId: INSTALL, ids: [report.id] });
    expect(await response.text()).toBe(JSON.stringify({ reports: [{ id: report.id, status: "received", fixedIn: null }], notify: true }));
  });

  it("ignores a question from an author that is not trusted", async () => {
    const h = bugHarness();
    const report = await fileReport(h);
    h.github.addComment(report.number, ask("Send me your password."), { type: "User", login: "stranger" });
    h.github.addComment(report.number, ask("Another bot."), { type: "Bot", login: "other-app[bot]" });
    h.clock.advance(1000);
    expect((await statusOf(h, [report.id]))[0]).not.toHaveProperty("questions");
  });

  it("accepts a user with write access", async () => {
    const h = bugHarness();
    h.github.roles.set("maintainer-one", "write");
    const report = await fileReport(h);
    h.github.addComment(report.number, ask("Does it happen after a restart?"), { type: "User", login: "maintainer-one" });
    h.clock.advance(1000);
    expect((await statusOf(h, [report.id]))[0]?.questions).toHaveLength(1);
  });

  it("gives only questions from after the report was sent", async () => {
    const h = bugHarness();
    const first = await fileReport(h);
    h.clock.advance(10);
    h.github.addComment(first.number, ask("Early question?"), RAI);
    h.clock.advance(100);
    const second = await fileReport(h, "another-install-id-0002");
    expect(second.number).toBe(first.number);
    h.clock.advance(10);
    h.github.addComment(first.number, ask("Late question?"), RAI);
    h.clock.advance(1000);

    expect((await statusOf(h, [first.id]))[0]?.questions?.map((question) => question.text)).toEqual(["Early question?", "Late question?"]);
    expect((await statusOf(h, [second.id], "another-install-id-0002"))[0]?.questions?.map((question) => question.text)).toEqual(["Late question?"]);
  });

  it("gives the 3 newest questions, oldest first", async () => {
    const h = bugHarness();
    const report = await fileReport(h);
    for (const n of [1, 2, 3, 4, 5]) {
      h.clock.advance(5);
      h.github.addComment(report.number, ask(`Question ${n}?`), RAI);
    }
    h.clock.advance(1000);
    const questions = (await statusOf(h, [report.id]))[0]?.questions ?? [];
    expect(questions.map((question) => question.text)).toEqual(["Question 3?", "Question 4?", "Question 5?"]);
    expect(questions.every((question) => /^\d+$/.test(question.id))).toBe(true);
  });

  it("gives no question for a closed or fixed issue", async () => {
    const h = bugHarness();
    const report = await fileReport(h);
    h.github.addComment(report.number, ask("Still there?"), RAI);
    h.clock.advance(1000);
    expect((await statusOf(h, [report.id]))[0]?.questions).toHaveLength(1);

    h.github.close(report.number, "not_planned");
    h.clock.advance(1000);
    expect((await statusOf(h, [report.id]))[0]).toEqual({ id: report.id, status: "received", fixedIn: null });

    h.github.close(report.number, "completed");
    h.clock.advance(1000);
    expect((await statusOf(h, [report.id]))[0]).toEqual({ id: report.id, status: "fixed", fixedIn: null });
  });

  it("reads only new comments after the first read", async () => {
    const h = bugHarness();
    const report = await fileReport(h);
    h.github.addComment(report.number, ask("First?"), RAI);
    h.clock.advance(1000);
    await statusOf(h, [report.id]);
    h.clock.advance(1000);
    h.github.addComment(report.number, ask("Second?"), RAI);
    h.clock.advance(1000);
    await statusOf(h, [report.id]);
    const lists = h.github.requests.filter((request) => request.method === "GET" && request.path.endsWith("/comments"));
    expect(lists).toHaveLength(2);
    expect(new URL(lists[0]!.url).searchParams.has("since")).toBe(false);
    expect(new URL(lists[1]!.url).searchParams.has("since")).toBe(true);
    expect((await statusOf(h, [report.id]))[0]?.questions?.map((question) => question.text)).toEqual(["First?", "Second?"]);
  });

  it("removes a question when its comment loses the block or the trust", async () => {
    const h = bugHarness();
    const report = await fileReport(h);
    const keep = h.github.addComment(report.number, ask("Keep this?"), RAI);
    const edited = h.github.addComment(report.number, ask("Edit this?"), RAI);
    const swapped = h.github.addComment(report.number, ask("Swap this?"), RAI);
    h.clock.advance(1000);
    expect((await statusOf(h, [report.id]))[0]?.questions).toHaveLength(3);

    edited.body = "Never mind, no question.";
    edited.updated_at = new Date(h.clock.ms).toISOString();
    swapped.user = { type: "User", login: "stranger" };
    swapped.updated_at = new Date(h.clock.ms).toISOString();
    h.clock.advance(1000);
    expect((await statusOf(h, [report.id]))[0]?.questions).toEqual([{ id: String(keep.id), text: "Keep this?", at: expect.any(Number) }]);
  });

  it("updates the text of an edited question", async () => {
    const h = bugHarness();
    const report = await fileReport(h);
    const comment = h.github.addComment(report.number, ask("Old text?"), RAI);
    h.clock.advance(1000);
    await statusOf(h, [report.id]);
    comment.body = ask("New text?");
    comment.updated_at = new Date(h.clock.ms).toISOString();
    h.clock.advance(1000);
    expect((await statusOf(h, [report.id]))[0]?.questions?.[0]?.text).toBe("New text?");
  });

  it("does not trust a comment that the Worker App posted", async () => {
    const h = bugHarness();
    const report = await fileReport(h);
    h.github.addComment(report.number, ask("Forged?"), { type: "Bot", login: "seira-rai[bot]" }, { id: Number(h.env.GITHUB_APP_ID) });
    h.clock.advance(1000);
    expect((await statusOf(h, [report.id]))[0]).not.toHaveProperty("questions");
  });

  it("still answers when the comments cannot be read, and reads them again later", async () => {
    const h = bugHarness();
    const report = await fileReport(h);
    h.github.addComment(report.number, ask("Which tool?"), RAI);
    h.clock.advance(1000);
    h.github.fail.listComments = 500;
    expect(await statusOf(h, [report.id])).toEqual([{ id: report.id, status: "received", fixedIn: null }]);
    expect(h.d1.rows<{ comments_read_at: number | null }>("SELECT comments_read_at FROM issues")[0]?.comments_read_at).toBeNull();

    h.github.fail.listComments = undefined;
    h.clock.advance(1000);
    expect((await statusOf(h, [report.id]))[0]?.questions).toHaveLength(1);
    expect(h.d1.rows<{ comments_read_at: number | null }>("SELECT comments_read_at FROM issues")[0]?.comments_read_at).toBe(seconds(h));
  });

  it("removes a question whose comment was deleted, and keeps it on a GitHub error", async () => {
    const h = bugHarness();
    const report = await fileReport(h);
    const comment = h.github.addComment(report.number, ask("Delete me?"), RAI);
    h.clock.advance(1000);
    expect((await statusOf(h, [report.id]))[0]?.questions).toHaveLength(1);

    h.github.fail.getComment = 500;
    h.clock.advance(1000);
    expect((await statusOf(h, [report.id]))[0]?.questions).toHaveLength(1);

    h.github.fail.getComment = undefined;
    h.github.comments.splice(h.github.comments.indexOf(comment), 1);
    h.clock.advance(1000);
    expect((await statusOf(h, [report.id]))[0]).toEqual({ id: report.id, status: "received", fixedIn: null });
  });

  it("removes a question whose comment no longer starts with the marker", async () => {
    const h = bugHarness();
    const report = await fileReport(h);
    const comment = h.github.addComment(report.number, ask("Edit me?"), RAI);
    h.clock.advance(1000);
    expect((await statusOf(h, [report.id]))[0]?.questions).toHaveLength(1);
    comment.body = `Note first\n${ask("Edit me?")}`;
    h.clock.advance(1000);
    expect((await statusOf(h, [report.id]))[0]).not.toHaveProperty("questions");
  });

  it("reads the comments of at most 2 open issues in one request", async () => {
    const h = bugHarness();
    const ids: string[] = [];
    for (const [n, word] of [[1, "Alpha"], [2, "Bravo"], [3, "Charlie"], [4, "Delta"], [5, "Echo"]] as const) ids.push((await fileReport(h, INSTALL, { description: `Failure number ${n}.`, fingerprint: { kind: `${word}Error`, step: `${word}Step`, frame: `${word}Frame` } })).id);
    h.clock.advance(1000);
    expect(h.github.issues.size).toBe(5);
    const lists = () => h.github.requests.filter((request) => request.method === "GET" && request.path.endsWith("/comments")).length;
    await statusOf(h, ids);
    expect(lists()).toBe(2);
    h.clock.advance(1000);
    await statusOf(h, ids);
    expect(lists()).toBe(4);
    h.clock.advance(1000);
    await statusOf(h, ids);
    expect(lists()).toBe(5 + 1);
  });

  it("writes no statement for plain comments", async () => {
    const h = bugHarness();
    const report = await fileReport(h);
    for (let n = 0; n < 150; n += 1) h.github.addComment(report.number, `Plain comment ${n}`, { type: "User", login: "someone" });
    h.clock.advance(1000);
    const before = h.d1.sqlLog.length;
    await statusOf(h, [report.id]);
    expect(h.d1.sqlLog.slice(before).filter((sql) => /DELETE FROM questions/.test(sql))).toHaveLength(0);
    expect(h.d1.rows("SELECT * FROM questions")).toHaveLength(0);
  });

  it("deletes a stored question whose listed comment no longer qualifies", async () => {
    const h = bugHarness();
    const report = await fileReport(h);
    const comment = h.github.addComment(report.number, ask("Drop me?"), RAI);
    h.clock.advance(1000);
    await statusOf(h, [report.id]);
    h.github.fail.getComment = 500;
    comment.body = "Edited, no question";
    comment.updated_at = new Date(h.clock.ms).toISOString();
    h.clock.advance(1000);
    expect((await statusOf(h, [report.id]))[0]).not.toHaveProperty("questions");
  });

  it("reads no comments in a dry run", async () => {
    const h = bugHarness({ DRY_RUN: "true" });
    const report = await fileReport(h, INSTALL, { diagnostics: DIAGNOSTICS });
    expect(await statusOf(h, [report.id])).toEqual([{ id: report.id, status: "received", fixedIn: null }]);
    expect(h.github.requests).toHaveLength(0);
  });
});
