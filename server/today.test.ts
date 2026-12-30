import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";
import { failedTurnTool } from "../shared/failed-turn.ts";
import type { InboxRow } from "../shared/inbox.ts";
import { countsAsNeed, type NeedsYouItem } from "../shared/today.ts";
import { TRIAL_CREDIT_REFUSED } from "../shared/trial-credit.ts";
import { SEES_EVERYTHING, VisibleSet, routineVisible, startRunVisible } from "./bot-visibility.ts";
import { DATA_DIR } from "./config.ts";
import { closeMessageDb, personCarriedOn } from "./message-db.ts";
import { Store, type Message } from "./store.ts";
import { needsYouNow, todayReport, type TodaySources, type TodayViewer } from "./today.ts";
import { boardView, type BoardSources } from "./board.ts";
import type { Todo } from "../shared/todo.ts";

const MIDNIGHT = new Date(2026, 9, 17).getTime();
const NOW = new Date(2026, 9, 17, 15, 0).getTime();
const at = (hour: number, minute = 0, second = 0) => new Date(2026, 9, 17, hour, minute, second).getTime();
const HOUR = 3_600_000;

beforeEach(() => {
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
});

type Run = ReturnType<NonNullable<TodaySources["routines"]>["listRuns"]>[number];

function world() {
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const atlas = store.createBot({ name: "Atlas", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
  const pepper = store.createBot({ name: "Pepper", modelSelection: { instanceId: "codex", model: "gpt-5.5" } });
  const runs: Run[] = [];
  const routineList: Array<{ botId: string; groupId?: string }> = [];
  const parked: TodaySources["parked"][number][] = [];
  const engines: Array<TodaySources["engines"][number]> = [];
  const sources = (): TodaySources => ({
    bots: store.bots, groups: store.groups, engines, parked,
    routines: { listRoutines: () => routineList, listRuns: () => runs },
  });
  const say = (threadId: string, message: Omit<Message, "id" | "at"> & { at: number }) => store.appendMessage(threadId, message);
  const tool = (threadId: string, time: number, name: string, ok: boolean | undefined, extra: Partial<NonNullable<Message["tool"]>> & { turnId?: string; from?: Message["from"] } = {}) => {
    const { turnId, from, ...rest } = extra;
    return say(threadId, { role: "bot", kind: "activity", at: time, tool: { name, ok, ...rest }, ...(turnId ? { turnId } : {}), ...(from ? { from } : {}) });
  };
  const digest = (threadId: string, botId: string, time: number, turnId: string, reply: string, succeeded: boolean, requestMessageId?: string) =>
    say(threadId, {
      role: "bot", kind: "digest", at: time, turnId, turnSucceeded: succeeded, ...(requestMessageId ? { requestMessageId } : {}),
      digest: { turnId, botId, threadId, at: time, durationMs: 1_000, tools: [], memory: [], reply, hookCoverage: "none" },
    });
  const fail = (threadId: string, time: number, cause: string, flags: Parameters<typeof failedTurnTool>[1] = {}, turnId?: string) =>
    say(threadId, { role: "bot", kind: "activity", at: time, tool: failedTurnTool(cause, flags), ...(turnId ? { turnId } : {}) });
  return { store, atlas, pepper, runs, routineList, parked, engines, sources, say, tool, digest, fail };
}

const ADMIN: TodayViewer = { admin: true, thread: () => true, routine: () => true, run: () => true };

function seededDay() {
  const w = world();
  const briefing = w.store.createTask(w.atlas.id, "Morning briefing · Oct 17", false)!;
  w.tool(briefing.threadId, at(9, 0, 10), "mcp__composio__GMAIL_FETCH_EMAILS", true, { turnId: "t1" });
  w.tool(briefing.threadId, at(9, 0, 40), "mcp__composio__GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID", true, { turnId: "t1" });
  w.tool(briefing.threadId, at(9, 1), "mcp__composio__GMAIL_CREATE_EMAIL_DRAFT", true, { turnId: "t1" });
  w.digest(briefing.threadId, w.atlas.id, at(9, 2), "t1", "Here is your morning briefing for Oct 17.", true);
  w.runs.push({ id: "run-brief", routineId: "r-brief", routineName: "Morning briefing", botId: w.atlas.id, status: "completed", manual: false,
    triggerSource: "schedule", threadId: briefing.threadId, scheduledFor: at(9), startedAt: at(9), finishedAt: at(9, 2, 30) });

  const asked = w.say(w.atlas.threadId, { role: "user", kind: "text", text: "Reply to Sam about the refund", at: at(10) });
  w.tool(w.atlas.threadId, at(10, 1), "mcp__composio__GMAIL_SEND_EMAIL", true, { turnId: "t2" });
  w.tool(w.atlas.threadId, at(10, 1, 10), "Bash", true, { turnId: "t2" });
  w.tool(w.atlas.threadId, at(10, 1, 20), "mcp__composio__GMAIL_SEND_EMAIL", false, { turnId: "t2", output: "Error: invalid recipient" });
  w.digest(w.atlas.threadId, w.atlas.id, at(10, 2), "t2", "**Sent** the refund reply to Sam. It went out at 10:01.", true, asked.id);

  const sweep = w.store.createTask(w.pepper.id, "Lead list", false)!;
  const peer = w.say(sweep.threadId, { role: "user", kind: "text", text: "Post the lead list", at: at(11), peerAsk: { botId: w.atlas.id, name: "Atlas" } });
  w.tool(sweep.threadId, at(11, 2), "COMPOSIO_MULTI_EXECUTE_TOOL", true, { turnId: "t3",
    input: JSON.stringify({ tools: [{ tool_slug: "SLACK_SEND_MESSAGE", arguments: {} }, { tool_slug: "HUBSPOT_CREATE_CONTACT", arguments: {} }] }) });
  w.digest(sweep.threadId, w.pepper.id, at(11, 5), "t3", "Posted the lead list to #sales.", true, peer.id);

  const api = w.say(w.pepper.threadId, { role: "user", kind: "text", text: "Refresh the orders sheet", at: at(12), via: "api" });
  w.fail(w.pepper.threadId, at(12, 20), "no activity for 20 minutes — the turn was stopped", {}, "t4");
  w.digest(w.pepper.threadId, w.pepper.id, at(12, 20, 5), "t4", "", false, api.id);
  w.fail(w.pepper.threadId, at(13), "turn interrupted — Seira restarted");

  const digestTask = w.store.createTask(w.pepper.id, "Inbox digest", false)!;
  w.runs.push({ id: "run-digest", routineId: "r-digest", routineName: "Inbox digest", botId: w.pepper.id, status: "completed", manual: true,
    triggerSource: "manual", threadId: digestTask.threadId, scheduledFor: at(14), startedAt: at(14), finishedAt: at(14, 0, 30) });
  w.runs.push({ id: "run-leads", routineId: "r-leads", routineName: "Lead sweep", botId: w.pepper.id, status: "failed", manual: false,
    triggerSource: "webhook", scheduledFor: at(8), finishedAt: at(8), error: "Could not create a task for this run" });
  w.runs.push({ id: "run-kpi", routineId: "r-kpi", routineName: "Weekly KPI report", botId: w.atlas.id, status: "missed", manual: false,
    triggerSource: "schedule", scheduledFor: at(6), error: "Seira was not running at 06:00" });
  w.runs.push({ id: "run-stopped", routineId: "r-brief", routineName: "Morning briefing", botId: w.atlas.id, status: "cancelled", manual: true, scheduledFor: at(7), finishedAt: at(7, 5) });
  w.runs.push({ id: "run-live", routineId: "r-brief", routineName: "Morning briefing", botId: w.atlas.id, status: "running", manual: true, scheduledFor: at(14, 50), startedAt: at(14, 50) });
  w.routineList.push({ botId: w.atlas.id }, { botId: w.pepper.id });

  const yesterday = MIDNIGHT - 8 * HOUR;
  w.tool(w.atlas.threadId, yesterday, "mcp__composio__NOTION_CREATE_PAGE", true, { turnId: "t0" });
  w.digest(w.atlas.threadId, w.atlas.id, yesterday + 60_000, "t0", "Filed the weekly notes in Notion.", true);
  return { ...w, briefing, sweep, digestTask };
}

describe("today's report", () => {
  it("counts finished outcomes once, routines OK and failed, and the minutes they stand for", () => {
    const w = seededDay();
    const report = todayReport(w.sources(), ADMIN, MIDNIGHT, NOW);
    expect(report.tiles).toEqual([
      { category: "emailRead", count: 2 }, { category: "draft", count: 1 }, { category: "emailSent", count: 1 },
      { category: "message", count: 1 }, { category: "report", count: 2 }, { category: "lead", count: 1 },
    ]);
    expect(report.routines).toEqual({ ok: 2, failed: 2 });
    expect(report.minutesSaved).toBe(2 * 2 + 5 + 4 + 2 + 2 * 15 + 3);
    expect(report.routineCount).toBe(2);
    expect(report.since).toBe(MIDNIGHT);
    expect(report.until).toBe(NOW);
  });

  it("lists each finished piece of work once, newest first, with who started it and what it produced", () => {
    const w = seededDay();
    const { lines, moreLines } = todayReport(w.sources(), ADMIN, MIDNIGHT, NOW);
    expect(lines.map(({ id: _id, ...line }) => line)).toEqual([
      { at: at(14, 0, 30), botId: w.pepper.id, threadId: w.digestTask.threadId, routineId: "r-digest", title: "Inbox digest", ok: true, startedBy: "manual", outcomes: { report: 1 } },
      { at: at(13), botId: w.pepper.id, threadId: w.pepper.threadId, title: "", ok: false, error: "turn interrupted — Seira restarted", outcomes: {} },
      { at: at(12, 20, 5), botId: w.pepper.id, threadId: w.pepper.threadId, title: "", ok: false, error: "no activity for 20 minutes — the turn was stopped", outcomes: {}, startedBy: "api" },
      { at: at(11, 5), botId: w.pepper.id, threadId: w.sweep.threadId, title: "Posted the lead list to #sales.", ok: true, outcomes: { message: 1, lead: 1 }, startedBy: "bot" },
      { at: at(10, 2), botId: w.atlas.id, threadId: w.atlas.threadId, title: "Sent the refund reply to Sam. It went out at 10:01.", ok: true, outcomes: { emailSent: 1 }, startedBy: "person" },
      { at: at(9, 2, 30), botId: w.atlas.id, threadId: w.briefing.threadId, routineId: "r-brief", title: "Morning briefing", ok: true, startedBy: "schedule", outcomes: { emailRead: 2, draft: 1, report: 1 } },
      { at: at(8), botId: w.pepper.id, routineId: "r-leads", title: "Lead sweep", ok: false, error: "Could not create a task for this run", startedBy: "webhook", outcomes: {} },
      { at: at(6), botId: w.atlas.id, routineId: "r-kpi", title: "Weekly KPI report", ok: false, error: "Seira was not running at 06:00", startedBy: "schedule", outcomes: {} },
    ]);
    expect(moreLines).toBe(0);
  });

  it("opens a run where it reported, and lists no run that found nothing new", () => {
    const w = seededDay();
    const brief = w.runs.find((run) => run.id === "run-brief")!;
    brief.report = { state: "posted", threadId: w.atlas.threadId, messageId: "report-line" };
    w.runs.find((run) => run.id === "run-digest")!.report = { state: "quiet" };
    const report = todayReport(w.sources(), ADMIN, MIDNIGHT, NOW);
    expect(report.lines.find((line) => line.id === "run-brief")).toMatchObject({ threadId: w.atlas.threadId, title: "Morning briefing" });
    expect(report.lines.some((line) => line.id === "run-digest")).toBe(false);
    expect(report.routines).toEqual({ ok: 2, failed: 2 });
  });

  it("reads a longer window back to its start, and never further than eight days", () => {
    const w = seededDay();
    const week = todayReport(w.sources(), ADMIN, MIDNIGHT - 6 * 24 * HOUR, NOW);
    expect(week.tiles).toContainEqual({ category: "doc", count: 1 });
    expect(week.lines.at(-1)).toMatchObject({ title: "Filed the weekly notes in Notion.", outcomes: { doc: 1 } });
    expect(todayReport(w.sources(), ADMIN, 0, NOW).since).toBe(NOW - 8 * 24 * HOUR);
    expect(todayReport(w.sources(), ADMIN, NOW + HOUR, NOW).since).toBe(NOW);
  });

  it("shows a member only the bots they can see", () => {
    const w = seededDay();
    w.store.patchBot(w.pepper.id, { visibility: "admins" });
    const visible = new VisibleSet(w.store.bots, w.store.groups, { kind: "member", email: "ada@example.test" });
    const member: TodayViewer = { admin: false, thread: (id) => visible.thread(id), routine: (routine) => routineVisible(routine, visible), run: (run) => startRunVisible(run, visible) };
    const report = todayReport(w.sources(), member, MIDNIGHT, NOW);
    expect(new Set(report.lines.map((line) => line.botId))).toEqual(new Set([w.atlas.id]));
    expect(report.tiles.map((tile) => tile.category)).toEqual(["emailRead", "draft", "emailSent", "report"]);
    expect(report.routines).toEqual({ ok: 1, failed: 1 });
    expect(report.routineCount).toBe(1);
    const everyone = new VisibleSet(w.store.bots, w.store.groups, SEES_EVERYTHING);
    expect(todayReport(w.sources(), { ...member, thread: (id) => everyone.thread(id), routine: (routine) => routineVisible(routine, everyone), run: (run) => startRunVisible(run, everyone) }, MIDNIGHT, NOW).lines).toHaveLength(8);
  });

  it("excludes a hidden run from chat summaries, totals and questions without hiding later work", () => {
    const w = world();
    const primary = w.atlas.threadId;
    const step = w.pepper.threadId;
    w.runs.push({
      id: "hidden", botId: w.atlas.id, workflowBotIds: [w.atlas.id, w.pepper.id], workflowId: "flow",
      routineId: "hook", routineName: "Private report", status: "failed", error: "Private failure",
      triggerSource: "webhook", manual: false, scheduledFor: at(8), startedAt: at(8), finishedAt: at(9),
      threadId: primary, stepThreads: { [step]: {} },
    });
    w.tool(primary, at(8, 1), "mcp__composio__GMAIL_FETCH_EMAILS", true);
    w.digest(primary, w.atlas.id, at(8, 2), "main", "Private summary", true);
    w.fail(step, at(8, 3), "Private step failure");
    w.digest(step, w.pepper.id, at(9, 0, 5), "step", "Private step result", true);
    w.say(step, { role: "bot", kind: "options", at: at(8, 15), card: {
      title: "Private question", subtitle: "", options: ["A", "B"], requestType: "question", requestId: "q-private",
    } });
    w.digest(primary, w.atlas.id, at(10), "later", "Later work", true);
    const member = new VisibleSet(w.store.bots, w.store.groups, { kind: "member" });
    const viewer = { ...ADMIN, admin: false, run: (run: Run) => startRunVisible(run, member) };
    const report = todayReport(w.sources(), viewer, MIDNIGHT, NOW);
    expect(report.lines.map((line) => line.title)).toEqual(["Later work"]);
    expect(report).toMatchObject({ tiles: [], minutesSaved: 0, routines: { ok: 0, failed: 0 }, needsYou: [] });
    expect(needsYouNow(w.sources(), viewer, NOW)).toEqual([]);
    const owner = todayReport(w.sources(), ADMIN, MIDNIGHT, NOW);
    expect(owner.routines.failed).toBe(1);
    expect(owner.tiles).toContainEqual({ category: "emailRead", count: 1 });
    expect(owner.needsYou).toContainEqual(expect.objectContaining({ text: "Private question" }));
  });

  it("caps the lines it returns and says how many more there were", () => {
    const w = world();
    for (let i = 0; i < 305; i++) w.digest(w.atlas.threadId, w.atlas.id, at(10) + i * 1_000, `turn-${i}`, `Answer ${i}.`, true);
    const report = todayReport(w.sources(), ADMIN, MIDNIGHT, NOW);
    expect(report.lines).toHaveLength(300);
    expect(report.lines[0]!.title).toBe("Answer 304.");
    expect(report.moreLines).toBe(5);
  });
});

describe("needs you", () => {
  const kinds = (items: NeedsYouItem[]) => items.map((item) => [item.kind, "instanceId" in item ? item.instanceId : "app" in item ? item.app : "place" in item ? item.place.state : "credit" in item ? item.credit : item.text]);

  function blocked() {
    const w = world();
    const rex = w.store.createBot({ name: "Rex", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
    const zed = w.store.createBot({ name: "Zed", modelSelection: { instanceId: "grok", model: "grok-5" } });
    const lou = w.store.createBot({ name: "Lou", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
    const kai = w.store.createBot({ name: "Kai", modelSelection: { instanceId: "claude", model: "claude-sonnet-5" } });
    w.fail(w.atlas.threadId, at(9), "Invalid API key · Please run /login", { setup: true });
    w.fail(lou.threadId, at(8), "401 Unauthorized: OAuth token has expired");
    w.fail(kai.threadId, at(8, 30), TRIAL_CREDIT_REFUSED.paused);
    w.fail(w.pepper.threadId, at(9, 30), "You've hit your usage limit. Try again at 3pm.", { text: { key: "chat.notice.usageLimit", params: { provider: "Codex", detail: "" } } });
    w.fail(rex.threadId, at(10), TRIAL_CREDIT_REFUSED.used_up);
    w.fail(rex.threadId, at(10, 5), "This month's cloud desktop hours are used up.", { place: { state: "cc-no-hours", params: { bot: "Rex" }, source: "works-on" } });
    w.fail(zed.threadId, at(10, 6), "Cloud computers can't start right now.", { place: { state: "cc-unavailable", params: { bot: "Zed" }, source: "works-on" } });
    w.fail(zed.threadId, at(10, 7), "turn interrupted — Seira restarted");
    w.tool(w.atlas.threadId, at(11), "mcp__composio__GMAIL_SEND_EMAIL", false, { output: "Error: 401 Unauthorized. The connected account's token has expired; reconnect Gmail." });
    w.tool(w.atlas.threadId, at(11, 1), "mcp__composio__SLACK_SEND_MESSAGE", false, { output: "channel_not_found" });
    const zedTask = w.store.createTask(zed.id, "Newsletter", false)!;
    w.say(zedTask.threadId, { role: "bot", kind: "options", at: at(12), card: { title: "Which list should I send the newsletter to?", subtitle: "", options: ["Customers", "Everyone"], requestType: "question", requestId: "q1" } });
    w.say(w.atlas.threadId, { role: "bot", kind: "options", at: at(12, 1), card: { title: "Run a command?", subtitle: "rm -rf build", options: ["Allow", "Deny"], requestType: "permission", requestId: "p1", tool: "Bash" } });
    w.say(w.atlas.threadId, { role: "bot", kind: "options", at: at(12, 2), card: { title: "Send now or tomorrow?", subtitle: "", options: ["Now", "Tomorrow"], requestType: "question", requestId: "q2", answered: "Now" } });
    w.say(w.pepper.threadId, { role: "bot", kind: "options", at: at(12, 5), card: { title: "Switch to Claude?", subtitle: "Codex reached its limit", options: ["Switch", "Wait"], quotaSwitch: { engines: [{ instanceId: "claude", name: "Claude" }] } } });
    const drafts = w.store.createTask(rex.id, "Drafts", false)!;
    w.say(drafts.threadId, { role: "bot", kind: "options", at: at(12, 6), card: { title: "Which draft should go out?", subtitle: "Two drafts are ready", options: ["Short", "Long"] } });
    const parkedTask = w.store.createTask(w.pepper.id, "Outreach", false)!;
    w.parked.push({ id: "a1", botId: w.pepper.id, threadId: parkedTask.threadId, question: "Should I email the whole list or only last month's buyers?", createdAt: at(13) });
    w.engines.push({ instanceId: "grok", snapshot: { state: "available", authenticated: false } }, { instanceId: "claude", snapshot: { state: "available" } });
    return { ...w, rex, zed, lou, zedTask, parkedTask };
  }

  it("lists only what the person can fix, each once, most blocking first", () => {
    const w = blocked();
    const { needsYou } = todayReport(w.sources(), ADMIN, MIDNIGHT, NOW);
    expect(kinds(needsYou)).toEqual([
      ["signed-out", "grok"],
      ["signed-out", "claude"],
      ["out-of-credit", "used_up"],
      ["usage-limit", "codex"],
      ["connection", "Gmail"],
      ["place", "cc-no-hours"],
      ["question", "Should I email the whole list or only last month's buyers?"],
      ["question", "Which draft should go out?"],
      ["question", "Which list should I send the newsletter to?"],
    ]);
    expect(needsYou.find((item) => item.kind === "signed-out" && item.instanceId === "grok")).toMatchObject({ botIds: [w.zed.id] });
    expect(needsYou.find((item) => item.kind === "signed-out" && item.instanceId === "claude")).toMatchObject({ botIds: [w.lou.id, w.atlas.id], threadId: w.atlas.threadId });
    expect(needsYou.find((item) => item.kind === "question" && item.threadId === w.zedTask.threadId)).toMatchObject({ botId: w.zed.id });
    expect(needsYou.find((item) => item.kind === "usage-limit")).toMatchObject({ textCode: "chat.notice.usageLimit", textParams: { provider: "Codex", detail: "" } });
  });

  it("drops a failure once the bot finished a turn after it, an engine signed back in, or the app worked again", () => {
    const w = blocked();
    w.digest(w.pepper.threadId, w.pepper.id, at(14), "after", "Done.", true);
    w.digest(w.rex.threadId, w.rex.id, at(14), "after-rex", "Done.", true);
    w.engines.splice(0, 2, { instanceId: "grok", snapshot: { state: "available", authenticated: true } }, { instanceId: "claude", snapshot: { state: "available", authenticated: true } });
    w.tool(w.atlas.threadId, at(14, 1), "mcp__composio__GMAIL_FETCH_EMAILS", true);
    expect(kinds(todayReport(w.sources(), ADMIN, MIDNIGHT, NOW).needsYou)).toEqual([
      ["question", "Should I email the whole list or only last month's buyers?"],
      ["question", "Which draft should go out?"],
      ["question", "Which list should I send the newsletter to?"],
    ]);
  });

  it.each(["Send the draft", ""])("codes approval titles without changing the English for %j", (title) => {
    const w = world();
    w.say(w.atlas.threadId, { role: "bot", kind: "options", at: at(12), card: { title, subtitle: "", options: ["Allow", "Deny"], requestType: "permission", requestId: "permission" } });
    const items = todayReport(w.sources(), { ...ADMIN, asks: () => true }, MIDNIGHT, NOW).needsYou;
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject(title ? { text: `Approve: ${title}`, textCode: "chat.notice.approve", textParams: { what: title } } : { text: "Approve:" });
    if (!title) expect(items[0]).not.toHaveProperty("textCode");
  });

  it("keeps a question nobody answered after its turn ends, until the person answers it, within the week", () => {
    const w = world();
    const mia = w.store.createBot({ name: "Mia" });
    const card = { title: "Which price?", subtitle: "", options: ["$10", "$20"], requestType: "question" as const, requestId: "q3" };
    const asked = w.say(mia.threadId, { role: "bot", kind: "options", at: at(12, 3), card });
    w.digest(mia.threadId, mia.id, at(12, 18), "rt", "Nobody answered, so I went with $20.", true);
    w.digest(mia.threadId, mia.id, at(13), "next", "Done.", true);
    expect(todayReport(w.sources(), ADMIN, MIDNIGHT, NOW).needsYou).toEqual([
      { kind: "question", id: asked.id, at: at(12, 3), botId: mia.id, threadId: mia.threadId, text: "Which price?" },
    ]);
    expect(todayReport(w.sources(), ADMIN, MIDNIGHT, NOW + 8 * 24 * HOUR).needsYou).toEqual([]);

    w.store.patchMessage(mia.threadId, asked.id, { card: { ...card, answered: "answer", answeredText: "$10", dismissed: false } });
    expect(todayReport(w.sources(), ADMIN, MIDNIGHT, NOW).needsYou).toEqual([]);
  });

  it("lists a harness question card by its question, and leaves out one a bot is deciding or decided", () => {
    const w = world();
    const mia = w.store.createBot({ name: "Mia" });
    const asked = w.say(mia.threadId, { role: "bot", kind: "options", at: at(12, 3),
      card: { title: "Your bot has a question", subtitle: "CSV or Excel?", options: [], requestType: "question", requestId: "needs-input-a1-1" } });
    w.say(w.atlas.threadId, { role: "bot", kind: "options", at: at(12, 4), card: { title: "Your bot has a question", subtitle: "Which region?", options: [],
      requestType: "question", requestId: "needs-input-a2-1", answered: "answer", answeredBy: { kind: "bot", name: "Luchs" } } });
    w.parked.push({ id: "a2", botId: w.atlas.id, threadId: w.atlas.threadId, question: "Which region?", decide: {}, createdAt: at(12, 4) });
    expect(todayReport(w.sources(), ADMIN, MIDNIGHT, NOW).needsYou).toEqual([
      { kind: "question", id: asked.id, at: at(12, 3), botId: mia.id, threadId: mia.threadId, text: "CSV or Excel?" },
    ]);
  });

  it("drops a question the person closed, and lists a request asked again only where it was asked last", () => {
    const w = world();
    const mia = w.store.createBot({ name: "Mia" });
    const card = { title: "Which price?", subtitle: "", options: ["$10", "$20"], requestType: "question" as const, requestId: "q3" };
    w.say(mia.threadId, { role: "bot", kind: "options", at: at(12, 3), card: { ...card, dismissed: true } });
    w.say(w.atlas.threadId, { role: "bot", kind: "options", at: at(12, 4), card: { ...card, requestId: "q4" } });
    const task = w.store.createTask(w.atlas.id, "Pricing", false)!;
    const again = w.say(task.threadId, { role: "bot", kind: "options", at: at(12, 5), card: { ...card, requestId: "q4" } });
    w.digest(task.threadId, w.atlas.id, at(12, 20), "rt", "Went with $20.", true);
    expect(todayReport(w.sources(), ADMIN, MIDNIGHT, NOW).needsYou).toEqual([
      { kind: "question", id: again.id, at: at(12, 5), botId: w.atlas.id, threadId: task.threadId, text: "Which price?" },
    ]);
  });

  it("lists a run's question once, where its copy can be answered, not in the run's own conversation too", () => {
    const w = blocked();
    const card = { title: "Which list should I send the newsletter to?", subtitle: "", options: ["Customers", "Everyone"], requestType: "question" as const, requestId: "q1" };
    w.say(w.zed.threadId, { role: "bot", kind: "options", at: at(12, 0, 1), card, automation: { routineId: "r", runId: "run", name: "Newsletter", trigger: "schedule", executionThreadId: w.zedTask.threadId, scheduledFor: at(12), needsYou: true } });
    const questions = todayReport(w.sources(), ADMIN, MIDNIGHT, NOW).needsYou.filter((item) => item.kind === "question" && item.text === card.title);
    expect(questions).toEqual([expect.objectContaining({ threadId: w.zed.threadId })]);
  });

  it("looks a week back whatever the window, and gives someone who is not an admin only their bots' questions", () => {
    const w = blocked();
    w.fail(w.zed.threadId, NOW - 6 * 24 * HOUR, "Invalid API key · Please run /login", { setup: true });
    const member = todayReport(w.sources(), { ...ADMIN, admin: false }, NOW - HOUR, NOW);
    expect(member.needsYou.map((item) => item.kind)).toEqual(["question", "question", "question"]);
    w.fail(w.atlas.threadId, NOW - 8 * 24 * HOUR, TRIAL_CREDIT_REFUSED.ended);
    expect(kinds(todayReport(w.sources(), ADMIN, NOW - HOUR, NOW).needsYou)).toContainEqual(["out-of-credit", "used_up"]);
  });
});

describe("failed work in needs you", () => {
  type Handoff = ReturnType<NonNullable<TodaySources["handoffs"]>>[number];
  const handoff = (botId: string, threadId: string, extra: Partial<Handoff> = {}): Handoff => ({
    id: "h1", rootId: "h0", parentId: "h0", botId, threadId, text: "Draft the launch post\nUse the pricing page.", createdAt: at(10), startedAt: at(10, 5),
    status: "failed", result: "", outcomeDetail: "The pricing page did not load", mode: "work", ...extra,
  });
  const failedRun = (botId: string, threadId: string, extra: Partial<Run> = {}): Run => ({
    id: "run-1", routineId: "r-1", routineName: "Weekly report", botId, status: "failed", manual: false, threadId,
    scheduledFor: at(9), startedAt: at(9), finishedAt: at(9, 10), error: "Sheet not found", ...extra,
  });

  it("lists one item for a failed hand-off and one for a failed routine run", () => {
    const w = world();
    const task = w.store.createTask(w.pepper.id, "Launch post", false)!;
    const report = w.store.createTask(w.atlas.id, "Weekly report", false)!;
    const handoffs: Handoff[] = [handoff(w.pepper.id, task.threadId), handoff(w.atlas.id, w.atlas.threadId, { id: "h0", parentId: undefined, status: "source" })];
    w.runs.push(failedRun(w.atlas.id, report.threadId), failedRun(w.atlas.id, report.threadId, { id: "run-0", status: "completed", error: undefined }));
    expect(needsYouNow({ ...w.sources(), handoffs: () => handoffs }, ADMIN, NOW)).toEqual([
      { kind: "failed-handoff", id: "handoff:h1", at: at(10, 5), botId: w.pepper.id, threadId: task.threadId, text: "Draft the launch post", error: "The pricing page did not load" },
      { kind: "failed-run", id: "routine:run-1", at: at(9, 10), botId: w.atlas.id, routineId: "r-1", threadId: report.threadId, text: "Weekly report", error: "Sheet not found" },
    ]);
  });

  it("drops one moved to Done, one older than a week, and one the viewer may not see", () => {
    const w = world();
    const task = w.store.createTask(w.pepper.id, "Launch post", false)!;
    w.runs.push(failedRun(w.atlas.id, w.atlas.threadId), failedRun(w.atlas.id, w.atlas.threadId, { id: "run-old", finishedAt: NOW - 8 * 24 * HOUR }));
    const sources = { ...w.sources(), handoffs: () => [handoff(w.pepper.id, task.threadId)] };
    expect(needsYouNow({ ...sources, closed: (id: string) => (id === "handoff:h1" ? { at: at(11), by: { kind: "person" as const, name: "Ana" } } : undefined) }, ADMIN, NOW)
      .map((item) => item.id)).toEqual(["routine:run-1"]);
    expect(needsYouNow(sources, { ...ADMIN, admin: false, thread: (threadId) => threadId !== task.threadId, run: () => false }, NOW)).toEqual([]);
  });

  it("drops one that its person carried on with in the same conversation, here and on the Board", () => {
    const w = world();
    const task = w.store.createTask(w.pepper.id, "Launch post", false)!;
    const report = w.store.createTask(w.atlas.id, "Weekly report", false)!;
    w.runs.push(failedRun(w.atlas.id, report.threadId));
    const work = { handoffs: () => [handoff(w.pepper.id, task.threadId)], carriedOn: personCarriedOn };
    const everyone = { thread: () => true, bot: () => true, audience: () => true, routine: () => true };
    const left = () => needsYouNow({ ...w.sources(), ...work }, ADMIN, NOW).map((item) => item.id);
    const cards = () => boardView({ ...work, threads: [], runs: () => w.runs }, everyone, NOW).cards.map((card) => [card.id, card.column, card.state, card.updatedAt, card.error]);
    const ask = (threadId: string, time: number, extra: Partial<Message> = {}) => w.say(threadId, { role: "user", kind: "text", text: "Go on", at: time, ...extra }).id;
    const both = ["handoff:h1", "routine:run-1"];

    const early = ask(task.threadId, at(10, 4));
    w.digest(task.threadId, w.pepper.id, at(10, 6), "late-summary", "Done.", true, early);
    w.digest(task.threadId, w.pepper.id, at(10, 10), "peer", "Done.", true, ask(task.threadId, at(10, 9), { peerAsk: { botId: w.atlas.id, name: "Atlas" } }));
    w.digest(report.threadId, w.atlas.id, at(10, 10), "next-run", "Done.", true, ask(report.threadId, at(10, 9), { automated: true }));
    w.digest(task.threadId, w.pepper.id, at(10, 20), "failed-again", "", false, ask(task.threadId, at(10, 19)));
    w.digest(task.threadId, w.atlas.id, at(10, 30), "other-bot", "Done.", true, ask(task.threadId, at(10, 29)));
    expect(left()).toEqual(both);

    w.digest(task.threadId, w.pepper.id, at(11), "went-on", "Done.", true, ask(task.threadId, at(10, 50)));
    expect(left()).toEqual(["routine:run-1"]);
    w.digest(report.threadId, w.atlas.id, at(12), "went-on-too", "Done.", true, ask(report.threadId, at(11, 50)));
    expect(left()).toEqual([]);
    expect(cards()).toEqual(expect.arrayContaining([["handoff:h1", "done", "completed", at(11), undefined], ["routine:run-1", "done", "completed", at(12), undefined]]));
  });

  it("leaves out a to-do with no bot, which waits in To do", () => {
    const w = world();
    const todo = { id: "t1", title: "Plan the offsite", status: "open", start: { kind: "free" }, rank: 1, madeBy: { kind: "person", name: "R" },
      attempts: 0, depth: 0, createdAt: at(9), updatedAt: at(9) } as unknown as Todo;
    const unread: Todo = { ...todo, id: "t2", status: "needs-you", stuck: "unread" };
    const board: BoardSources = { handoffs: () => [], threads: [], runs: () => w.runs, todos: () => ({ todos: [todo, unread], picker: null }) };
    const everyone = { thread: () => true, bot: () => true, audience: () => true, routine: () => true };
    expect(boardView(board, everyone, NOW).cards).toEqual(["t1", "t2"].map((todoId) => expect.objectContaining({ column: "todo", state: "unassigned", todoId })));
    expect(needsYouNow({ ...w.sources(), handoffs: board.handoffs }, ADMIN, NOW)).toEqual([]);
  });
});

describe("the one list the Inbox, the Board and a place's dot count", () => {
  type Card = ReturnType<NonNullable<TodayViewer["waitingCards"]>>[number];
  const waiting = (id: string, botId: string, threadId: string | undefined, extra: Partial<Card> = {}): Card => ({
    id, kind: id.startsWith("todo") ? "todo" : "thread", column: "needs-you", state: "waiting-on-you", title: `Title of ${id}`, botId, ...(threadId ? { threadId } : {}), createdAt: at(9), updatedAt: at(9), ...extra,
  });
  const row = (id: string, botId: string, threadId: string, extra: Partial<InboxRow> = {}): InboxRow => ({
    id, kind: "ask", tab: "needs-you", from: { name: "Atlas", botId }, origin: { botId, threadId, title: "" }, text: id, at: at(10), unread: true, ...extra,
  });
  const command = { title: "Run a command?", subtitle: "rm -rf build", options: ["Allow", "Deny"], requestType: "permission" as const, tool: "Bash" };
  const ids = (items: NeedsYouItem[]) => items.map((item) => item.id).sort();

  it("lists stuck work once, after failed work, and not beside a question open in the same chat (security: nor another's)", () => {
    const w = world();
    const quiet = w.store.createTask(w.atlas.id, "Price list", false)!;
    const asking = w.store.createTask(w.pepper.id, "Leads", false)!;
    const message = w.say(asking.threadId, { role: "bot", kind: "options", at: at(12), card: { title: "Which list?", subtitle: "", options: ["A", "B"], requestType: "question", requestId: "q" } });
    const cards = [waiting("thread:quiet", w.atlas.id, quiet.threadId, { stuck: true }), waiting("thread:asking", w.pepper.id, asking.threadId, { stuck: true })];
    w.runs.push({ id: "run-1", routineId: "r-1", routineName: "Report", botId: w.atlas.id, status: "failed", manual: false, scheduledFor: at(9), finishedAt: at(9, 10) });
    const items = needsYouNow(w.sources(), { ...ADMIN, waitingCards: () => cards }, NOW);
    expect(items.map((item) => item.id)).toEqual([message.id, "routine:run-1", "thread:quiet"]);
    expect(items[2]).toEqual({ kind: "stuck", id: "thread:quiet", at: at(9), botId: w.atlas.id, threadId: quiet.threadId, text: "Title of thread:quiet" });
    expect(countsAsNeed(items[2]!)).toBe(true);
    const others = needsYouNow(w.sources(), { ...ADMIN, waitingCards: () => cards, inbox: { rows: [], mine: () => false } }, NOW);
    expect(others.filter((item) => item.kind === "stuck")).toEqual([]);
    expect(needsYouNow(w.sources(), { ...ADMIN, waitingCards: () => cards, asks: (botId) => botId === w.pepper.id }, NOW).filter((item) => item.kind === "stuck")).toEqual([]);
  });

  it("holds nothing of another person's private question in a team member's list, on the Board or in a shared chat (security)", () => {
    const w = world();
    const theirs = w.store.createTask(w.atlas.id, "Private pay question", false)!;
    const shared = w.store.createTask(w.atlas.id, "Shared chat", false)!;
    const mine = w.store.createTask(w.pepper.id, "My chat", false)!;
    w.say(theirs.threadId, { role: "bot", kind: "options", at: at(12), card: { title: "Private: what is the salary?", subtitle: "", options: ["A", "B"], requestType: "question", requestId: "q-private" } });
    w.say(shared.threadId, { role: "bot", kind: "options", at: at(12, 1), card: { ...command, requestId: "p-shared" } });
    w.parked.push({ id: "a1", botId: w.atlas.id, threadId: shared.threadId, question: "For the owner of Atlas?", createdAt: at(12, 2) });
    const cards = [waiting("thread:theirs", w.atlas.id, theirs.threadId), waiting("thread:shared", w.atlas.id, shared.threadId),
      waiting("todo:theirs", w.atlas.id, undefined, { question: "Private todo question" }), waiting("thread:mine", w.pepper.id, mine.threadId)];
    const rows = [row("not-mine", w.atlas.id, shared.threadId)];
    const member: TodayViewer = { ...ADMIN, admin: false, thread: (threadId) => threadId !== theirs.threadId, asks: (botId) => botId === w.pepper.id, inbox: { rows }, waitingCards: () => cards };
    const items = needsYouNow(w.sources(), member, NOW);
    expect(ids(items)).toEqual(["thread:mine"]);
    expect(JSON.stringify(items)).not.toMatch(/rivate|salary|rm -rf|owner of Atlas/);
  });

  it("lists off a team what the Inbox lists, and nothing it leaves out for this viewer", () => {
    const w = world();
    const guest = w.store.createTask(w.pepper.id, "Guest chat", false)!;
    const approval = w.say(w.atlas.threadId, { role: "bot", kind: "options", at: at(12), card: { ...command, requestId: "p1" } });
    w.say(guest.threadId, { role: "bot", kind: "options", at: at(12, 1), card: { ...command, requestId: "p2" } });
    const viewer = (rows: InboxRow[]): TodayViewer => ({ ...ADMIN, inbox: { rows, mine: (threadId) => threadId !== guest.threadId },
      waitingCards: () => [waiting("thread:atlas", w.atlas.id, w.atlas.threadId), waiting("thread:guest", w.pepper.id, guest.threadId)] });
    const listed = needsYouNow(w.sources(), viewer([row(approval.id, w.atlas.id, w.atlas.threadId, { card: approval.card! }),
      row("news", w.atlas.id, w.atlas.threadId, { kind: "message", tab: "info", text: "Pick a date", decision: true })]), NOW);
    expect(listed).toMatchObject([{ kind: "question", id: approval.id, text: "Approve: rm -rf build" }, { kind: "message", id: "news", from: "Atlas", decision: true }]);
    expect(listed.every(countsAsNeed)).toBe(true);
    expect(needsYouNow(w.sources(), viewer([]), NOW), "an approval this viewer may not answer is not theirs through its card either").toEqual([]);
  });

  it("holds nothing of a conversation the Inbox hides from this viewer, off a team, whichever side reads it (security)", () => {
    const w = world();
    const guest = w.store.createTask(w.pepper.id, "Guest chat", false)!, own = w.store.createTask(w.atlas.id, "Own chat", false)!;
    const each = [[guest.threadId, w.pepper.id, "guest"], [own.threadId, w.atlas.id, "owner"]] as const;
    const handoffs = each.map(([threadId, botId, who]) => ({ id: `h-${who}`, parentId: "h0", botId, threadId, text: `Draft for ${who}`, createdAt: at(10), status: "failed", result: "", mode: "work" })) as unknown as ReturnType<NonNullable<TodaySources["handoffs"]>>;
    for (const [threadId, botId, who] of each) {
      w.parked.push({ id: `parked-${who}`, botId, threadId, question: `Enter ${who} bank password`, createdAt: at(12) });
      w.runs.push({ id: `run-${who}`, routineId: `r-${who}`, routineName: `Report of ${who}`, botId, status: "failed", manual: false, threadId, scheduledFor: at(9), finishedAt: at(9, 10), error: "x" });
    }
    w.runs.push({ id: "run-early", routineId: "r-early", routineName: "Never started", botId: w.atlas.id, status: "failed", manual: false, scheduledFor: at(9), finishedAt: at(9, 10), error: "x" });
    const list = (mine: (threadId: string) => boolean, admin = true) => needsYouNow({ ...w.sources(), handoffs: () => handoffs }, { ...ADMIN, admin, inbox: { rows: [], mine },
      waitingCards: () => each.map(([threadId, botId, who]) => waiting(`todo:${who}`, botId, threadId, { question: `Question of ${who}` })) }, NOW);
    const forOwner = list((threadId) => threadId !== guest.threadId), forGuest = list((threadId) => threadId === guest.threadId, false);
    expect(ids(forOwner)).toEqual(["handoff:h-owner", "parked-owner", "routine:run-early", "routine:run-owner"]);
    expect(JSON.stringify(forOwner)).not.toContain("guest");
    expect(ids(forGuest), "a run with no conversation is its bot's owner's").toEqual(["handoff:h-guest", "parked-guest", "routine:run-guest"]);
    expect(JSON.stringify(forGuest)).not.toContain("owner");
  });

  it("tells an admin of an engine or connection problem in another person's conversation, without the words of the tool", () => {
    const w = world();
    const guest = w.store.createTask(w.pepper.id, "Guest chat", false)!;
    w.fail(guest.threadId, at(13), "You've hit your usage limit");
    w.tool(guest.threadId, at(12), "mcp__composio__GMAIL_FETCH_EMAILS", false, { output: "Error: 401 unauthorized for guest@example.com" });
    const list = (admin: boolean, mine: boolean) => needsYouNow(w.sources(), { ...ADMIN, admin, inbox: { rows: [], mine: () => mine } }, NOW);
    expect(list(true, false).map((item) => [item.kind, "text" in item && item.text])).toEqual(expect.arrayContaining([["connection", ""], ["usage-limit", "You've hit your usage limit"]]));
    expect(JSON.stringify(list(true, false))).not.toContain("guest@example.com");
    expect(JSON.stringify(list(true, true))).toContain("guest@example.com");
    expect(list(false, true), "only an admin can fix it").toEqual([]);
  });

  it("leaves out a card of a conversation that waits on someone else, with nothing else open there (security)", () => {
    const w = world();
    const guest = w.store.createTask(w.pepper.id, "Guest chat", false)!;
    const viewer: TodayViewer = { ...ADMIN, inbox: { rows: [], mine: (threadId) => threadId === w.atlas.threadId },
      waitingCards: () => [waiting("thread:guest", w.pepper.id, guest.threadId), waiting("todo:guest", w.pepper.id, undefined), waiting("thread:atlas", w.atlas.id, w.atlas.threadId)] };
    expect(ids(needsYouNow(w.sources(), viewer, NOW))).toEqual(["thread:atlas"]);
  });

  it("counts a stopped todo, which has no conversation, beside a question open in its bot's main one", () => {
    const w = world();
    const viewer = (rows: InboxRow[]): TodayViewer => ({ ...ADMIN, inbox: { rows, mine: () => true }, waitingCards: () => [waiting("todo:stopped", w.atlas.id, undefined)] });
    expect(ids(needsYouNow(w.sources(), viewer([row("asked", w.atlas.id, w.atlas.threadId)]), NOW))).toEqual(["asked", "todo:stopped"]);
    expect(ids(needsYouNow(w.sources(), viewer([]), NOW)), "one answer takes one away").toEqual(["todo:stopped"]);
  });

  it("counts every ask of one conversation, a copied ask once, and a conversation or todo that waits with no ask", () => {
    const w = world();
    const run = w.store.createTask(w.atlas.id, "Run", false)!, quiet = w.store.createTask(w.pepper.id, "Quiet", false)!, todo = w.store.createTask(w.pepper.id, "Todo work", false)!;
    const card = (requestId: string) => ({ title: "Which?", subtitle: "", options: ["A"], requestType: "question" as const, requestId });
    const rows = [row("one", w.atlas.id, w.atlas.threadId, { card: card("q1") }), row("two", w.atlas.id, w.atlas.threadId, { card: card("q2"), at: at(10, 2) }),
      row("run-original", w.atlas.id, run.threadId, { card: card("q2"), at: at(10, 1) })];
    const viewer: TodayViewer = { ...ADMIN, inbox: { rows, mine: () => true }, waitingCards: () => [
      waiting("thread:atlas", w.atlas.id, w.atlas.threadId), waiting("thread:quiet", w.pepper.id, quiet.threadId),
      waiting("todo:t", w.pepper.id, todo.threadId, { question: "Which venue?" }), waiting("todo:same", w.atlas.id, w.atlas.threadId, { question: "Which?" }),
    ] };
    const items = needsYouNow(w.sources(), viewer, NOW);
    expect(ids(items)).toEqual(["one", "thread:quiet", "todo:t", "two"]);
    expect(items.find((item) => item.id === "todo:t")).toMatchObject({ kind: "question", threadId: todo.threadId, text: "Which venue?" });
  });
});
