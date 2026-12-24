import { describe, expect, it } from "vitest";
import type { HandoffView } from "./coordinator.ts";
import { createGoalDone, type GoalDoneDeps } from "./goal-done.ts";
import type { Message } from "./store.ts";

const row = (id: string, over: Partial<HandoffView> = {}): HandoffView => ({
  id, rootId: id, threadId: "chat", botId: "lead", key: "lead", text: `Instructions around ${id}`, asked: "Plan the launch", createdAt: 1, status: "failed", result: "", reported: true,
  executions: 1, lastProgressAt: 50, kind: "work", restarts: 0, mode: "work", reply: "resume", ...over,
});
/** A hand-off of the root "r" to a bot in a thread of its own, done at `at`. */
const part = (id: string, at: number, over: Partial<HandoffView> = {}): HandoffView =>
  row(id, { rootId: "r", parentId: "r", threadId: `t-${id}`, botId: "scout", asked: undefined, status: "completed", result: `Result ${id}`, lastProgressAt: at, ...over });

/** A line of the lead bot in the conversation, at `at`. */
const says = (at: number, over: Partial<Message> = {}): Message => ({ id: `s${at}`, at, role: "bot", kind: "text", text: "All set.", ...over }) as Message;

function world(rows: HandoffView[], over: Partial<GoalDoneDeps> = {}, store: object = {}, said: Message[] = []) {
  const lines: Message[] = [];
  const unread: string[] = [];
  const logged: string[] = [];
  const state = { rows, lines, unread, logged };
  const deps = {
    goal: () => state.rows, goalRun: () => undefined, withheld: () => false, language: () => "en", fromRoutine: () => false, log: (line: string) => { logged.push(line); },
    store: {
      appendMessage: (threadId: string, message: object) => { const saved = { id: `m${lines.length}`, at: 55 + lines.length * 10, ...message } as Message; expect(threadId).toBe("chat"); lines.push(saved); return saved; },
      bot: (id: string) => ({ id, name: id === "scout" ? "Scout" : "Lead", color: "blue" }),
      group: () => null, messagesFor: () => [...said, ...lines],
      taskByThread: (_bot: string, threadId: string) => ({ threadId, title: `Title ${threadId}` }),
      groupTaskByThread: (_group: string, threadId: string) => ({ threadId }),
      patchTask: (_bot: string, threadId: string) => { unread.push(threadId); }, markGroupThreadUnread: (_group: string, threadId: string) => { unread.push(threadId); },
    },
    ...over,
  } as unknown as GoalDoneDeps;
  Object.assign(deps.store, store);
  const ended = createGoalDone(deps);
  return { ...state, end: (next?: HandoffView[], ids = ["r"]) => { if (next) state.rows = next; ended(ids); return lines.map((line) => line.tool!.name); } };
}

describe("the line that a goal is done", () => {
  it("comes with the last part, with a link to the newest result, and once", () => {
    const { end, lines, unread } = world([row("r"), part("a", 20), part("b", 30), part("c", 10)]);
    expect(end()).toEqual(["Done: Plan the launch"]);
    expect(end()).toHaveLength(1);
    expect(lines[0]).toMatchObject({ role: "bot", kind: "activity", threadRef: { botId: "scout", threadId: "t-b", title: "Title t-b" }, goalDone: { goalId: "r" } });
    expect(lines[0]).not.toHaveProperty("from");
    expect(unread).toEqual(["chat"]);
  });

  it.each([
    ["a part still works", [row("r"), part("a", 20), part("b", 30, { status: "running" })]],
    ["a part waits for the person", [row("r"), part("a", 20), part("b", 30, { status: "waiting", question: "Which list?" })]],
    ["a part failed", [row("r"), part("a", 20), part("b", 30, { status: "failed" })]],
    ["a part was stopped", [row("r"), part("a", 20), part("b", 30), part("c", 40, { status: "cancelled" })]],
    ["the person stopped the lead bot", [row("r", { outcome: "stopped" }), part("a", 20), part("b", 30)]],
    ["the lead bot has not had its last turn", [row("r", { status: "waiting" }), part("a", 20), part("b", 30)]],
    ["there is one hand-off", [row("r"), part("a", 20)]],
    ["the second hand-off is only a notice", [row("r"), part("a", 20), part("b", 30, { mode: "notify" })]],
    ["no person asked for it", [row("r", { origin: { kind: "outside" } }), part("a", 20), part("b", 30)]],
  ])("does not come when %s", (_why, rows) => {
    expect(world(rows).end()).toEqual([]);
  });

  describe("when the last turn of the lead bot completed", () => {
    const rows = [row("r", { status: "completed", result: "The bot finished without a text reply", lastProgressAt: 40 }), part("a", 20), part("b", 30)];
    const end = (...said: Message[]) => world(rows, {}, {}, said).end();
    it("does not come when the person reads its answer", () => {
      expect(end(says(35))).toEqual([]);
      expect(end(says(30))).toEqual([]);
      expect(end(says(35, { kind: "widget", text: undefined }))).toEqual([]);
      expect(end(says(35, { text: "", attachments: [{ kind: "image", path: "/plan.png", mime: "image/png" }] }))).toEqual([]);
    });
    it("comes when only an earlier turn, which ended after the last part, had words", () => {
      const later = rows.map((one) => (one.id === "r" ? { ...one, startedAt: 36 } : one));
      expect(world(later, {}, {}, [says(35)]).end()).toHaveLength(1);
      expect(world(later, {}, {}, [says(35), says(38)]).end()).toEqual([]);
    });
    it("comes when the turn left nothing to read, whatever the server took as its result", () => {
      expect(end()).toHaveLength(1);
      expect(end(says(35, { text: " " }))).toHaveLength(1);
      expect(end(says(35, { kind: "activity", text: undefined, tool: { name: "Read" } }))).toHaveLength(1);
      expect(end(says(35, { role: "user" }))).toHaveLength(1);
      expect(end(says(35, { from: { botId: "scout", name: "Scout", color: "blue" } }))).toHaveLength(1);
    });
    it("comes when the lead bot spoke before the last part was done", () => {
      expect(end(says(25))).toHaveLength(1);
    });
  });

  it("comes when the last turn failed after some words", () => {
    expect(world([row("r"), part("a", 20), part("b", 30)], {}, {}, [says(35)]).end()).toHaveLength(1);
  });

  it("comes again for a goal that opened again, when that part is done", () => {
    const { end } = world([row("r"), part("a", 20), part("b", 30)]);
    end();
    expect(end([row("r"), part("a", 20), part("b", 30), part("c", 60, { status: "running" })])).toHaveLength(1);
    expect(end([row("r"), part("a", 20), part("b", 30), part("c", 60)])).toHaveLength(2);
    expect(end()).toHaveLength(2);
  });

  it("links only a result that this conversation may show and handed out itself", () => {
    const deep = part("deep", 40, { parentId: "a" });
    const { end, lines } = world([row("r"), part("a", 20), part("b", 30), deep], { withheld: (child) => child.id === "b" });
    end();
    expect(lines[0]!.threadRef?.threadId).toBe("t-a");
    const hidden = world([row("r", { asked: undefined }), part("a", 20), part("b", 30)], { withheld: () => true });
    expect(hidden.end()).toEqual(["notice: The work handed out here is done."]);
    expect(hidden.lines[0]).not.toHaveProperty("threadRef");
  });

  it("links an older result when the newest one has nothing to open here", () => {
    const rows = [row("r"), part("a", 20), part("b", 30, { botId: "gone" }), part("c", 40, { threadId: "chat" }), part("d", 50, { result: " " })];
    const { end, lines } = world(rows, {}, { bot: (id: string) => (id === "gone" ? null : { id, name: "Scout", color: "blue" }) });
    end();
    expect(lines[0]!.threadRef?.threadId).toBe("t-a");
    const closed = world([row("r"), part("a", 20), part("b", 30, { groupId: "closed" })], {}, { groupTaskByThread: () => undefined });
    closed.end();
    expect(closed.lines[0]).not.toHaveProperty("comm");
    expect(closed.lines[0]!.threadRef?.threadId).toBe("t-a");
  });

  it("does not come in a conversation that is gone", () => {
    const rows = [row("r"), part("a", 20), part("b", 30)];
    expect(world(rows, {}, { taskByThread: () => undefined }).end()).toEqual([]);
    expect(world(rows.map((one) => (one.id === "r" ? { ...one, groupId: "room" } : one)), {}, { groupTaskByThread: () => undefined }).end()).toEqual([]);
  });

  it("comes once for each goal of a conversation", () => {
    const { end, lines } = world([row("r"), part("a", 20), part("b", 30)]);
    end();
    end([row("s"), part("c", 40, { rootId: "s", parentId: "s" }), part("d", 50, { rootId: "s", parentId: "s" })], ["s"]);
    expect(lines.map((line) => line.goalDone?.goalId)).toEqual(["r", "s"]);
  });

  it("does not count a stopped notice as stopped work", () => {
    expect(world([row("r"), part("a", 20), part("b", 30), part("c", 40, { mode: "notify", status: "cancelled" })]).end()).toHaveLength(1);
  });

  it("shows no secret of the request", () => {
    const key = `ghp_${"a1B2".repeat(9)}`;
    const [line] = world([row("r", { asked: `Plan with ${key}` }), part("a", 20), part("b", 30)]).end();
    expect(line).toMatch(/^Done: Plan with /);
    expect(line).not.toContain(key);
  });

  it("joins the reply thread that the person asked in", () => {
    const asked = { id: "ask", at: 1, role: "user", kind: "text", text: "Plan the launch", threadRootId: "top" } as Message;
    const { end, lines } = world([row("r", { groupId: "room", requestThread: { rootId: "top", messageId: "ask" } }), part("a", 20), part("b", 30)], {}, { messagesFor: () => [asked] });
    end();
    expect(lines[0]).toMatchObject({ threadRootId: "top", goalDone: { goalId: "r" } });
  });

  it("goes on with the other goals when one line cannot be written", () => {
    const { end, lines, logged } = world([row("r"), part("a", 20), part("b", 30)], { goal: (id) => { if (id === "bad") throw new Error("disk full"); return [row("r"), part("a", 20), part("b", 30)]; } });
    expect(end(undefined, ["bad", "r"])).toHaveLength(1);
    expect(lines).toHaveLength(1);
    expect(logged).toEqual([expect.stringContaining("disk full")]);
  });

  describe("in a goal run of a group chat", () => {
    const step = (id: string, over: Partial<HandoffView> = {}) => row(id, { goalRunId: "run", groupId: "room", asked: undefined, status: "completed", result: "Next step.", lastProgressAt: 15, ...over });
    const rows = [step("r"), step("r2", { lastProgressAt: 25 }), part("a", 20), part("b", 30, { rootId: "r2", parentId: "r2", groupId: "other" })];
    const run = (status: string) => ({ goalRun: () => ({ goal: "Ship **it**", coordinatorBotId: "lead", status }) });
    it("counts the parts of every turn, and links the group chat that holds the result", () => {
      const { end, lines, unread } = world(rows, run("completed"));
      expect(end()).toEqual(["Done: Ship it"]);
      expect(lines[0]).toMatchObject({ goalDone: { goalId: "run" }, comm: { groupId: "other", threadId: "t-b", withBotId: "scout" } });
      expect(unread).toEqual(["chat"]);
    });
    it.each(["working", "blocked", "failed", "stopped", "limit-reached"])("stays out while the run is %s", (status) => {
      expect(world(rows, run(status)).end()).toEqual([]);
    });
    it("stays out of a goal that a routine started", () => {
      expect(world(rows, { ...run("completed"), fromRoutine: (id) => id === "run" }).end()).toEqual([]);
    });
    const by = (botId: string) => [says(35, { from: { botId, name: botId, color: "blue" } })];
    it("comes when another bot of the group chat, or a failed turn of the lead bot, was last", () => {
      expect(world([...rows, step("r3", { botId: "scout", lastProgressAt: 40 })], run("completed"), {}, by("scout")).end()).toHaveLength(1);
      expect(world([...rows, step("r3", { lastProgressAt: 40 })], run("completed"), {}, by("scout")).end()).toHaveLength(1);
      expect(world([...rows, step("r3", { status: "failed", lastProgressAt: 40 })], run("completed"), {}, by("lead")).end()).toHaveLength(1);
    });
    it("takes the lead bot of the run, not the bot of the first turn", () => {
      expect(world([...rows.map((one) => (one.id === "r" ? { ...one, botId: "scout" } : one)), step("r3", { lastProgressAt: 40 })], run("completed"), {}, by("lead")).end()).toEqual([]);
    });
    it("stays out when the lead bot spoke last, also only on the card of the goal", () => {
      expect(world([...rows, step("r3", { lastProgressAt: 40 })], run("completed"), {}, by("lead")).end()).toEqual([]);
      expect(world([...rows, step("r3", { lastProgressAt: 40, result: '<seira-goal>{"status":"completed","detail":"Shipped."}</seira-goal>' })], run("completed")).end()).toEqual([]);
      expect(world([...rows, step("r3", { lastProgressAt: 40, result: "settled" })], run("completed")).end()).toHaveLength(1);
    });
  });
});
