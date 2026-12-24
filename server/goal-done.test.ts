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

function world(rows: HandoffView[], over: Partial<GoalDoneDeps> = {}) {
  const lines: Message[] = [];
  const unread: string[] = [];
  const state = { rows, lines, unread };
  const deps = {
    goal: () => state.rows, goalRun: () => undefined, withheld: () => false, language: () => "en",
    store: {
      appendMessage: (threadId: string, message: object) => { const saved = { id: `m${lines.length}`, at: 100, ...message } as Message; expect(threadId).toBe("chat"); lines.push(saved); return saved; },
      bot: (id: string) => ({ id, name: id === "scout" ? "Scout" : "Lead", color: "blue" }),
      group: () => null, messagesFor: () => lines,
      taskByThread: (_bot: string, threadId: string) => ({ threadId, title: `Title ${threadId}` }),
      groupTaskByThread: (_group: string, threadId: string) => ({ threadId }),
      patchTask: (_bot: string, threadId: string) => { unread.push(threadId); }, markGroupThreadUnread: (_group: string, threadId: string) => { unread.push(threadId); },
    },
    ...over,
  } as unknown as GoalDoneDeps;
  const ended = createGoalDone(deps);
  return { ...state, end: (next?: HandoffView[]) => { if (next) state.rows = next; ended(["r"]); return lines.map((line) => line.tool!.name); } };
}

describe("the line that a goal is done", () => {
  it("comes with the last part, with a link to the newest result, and once", () => {
    const { end, lines, unread } = world([row("r"), part("a", 20), part("b", 30), part("c", 10)]);
    expect(end()).toEqual(["Done: Plan the launch"]);
    expect(end()).toHaveLength(1);
    expect(lines[0]).toMatchObject({ role: "bot", kind: "activity", threadRef: { botId: "scout", threadId: "t-b", title: "Title t-b" }, goalDone: { goalId: "r", parts: 3 } });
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
    ["the lead bot ended the goal itself", [row("r", { status: "completed", result: "All set.", lastProgressAt: 40 }), part("a", 20), part("b", 30)]],
    ["no person asked for it", [row("r", { origin: { kind: "outside" } }), part("a", 20), part("b", 30)]],
  ])("does not come when %s", (_why, rows) => {
    expect(world(rows).end()).toEqual([]);
  });

  it("comes when the lead bot said nothing at the end, or spoke before the last part was done", () => {
    expect(world([row("r", { status: "completed" }), part("a", 20), part("b", 30)]).end()).toHaveLength(1);
    expect(world([row("r", { status: "completed", result: "Asked them.", lastProgressAt: 25 }), part("a", 20), part("b", 30)]).end()).toHaveLength(1);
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

  describe("in a goal run of a group chat", () => {
    const step = (id: string, over: Partial<HandoffView> = {}) => row(id, { goalRunId: "run", groupId: "room", asked: undefined, status: "completed", result: "Next step.", lastProgressAt: 15, ...over });
    const rows = [step("r"), step("r2", { lastProgressAt: 25 }), part("a", 20), part("b", 30, { rootId: "r2", parentId: "r2", groupId: "other" })];
    const run = (status: string) => ({ goalRun: () => ({ goal: "Ship **it**", coordinatorBotId: "lead", status }) });
    it("counts the parts of every turn, and links the group chat that holds the result", () => {
      const { end, lines, unread } = world(rows, run("completed"));
      expect(end()).toEqual(["Done: Ship it"]);
      expect(lines[0]).toMatchObject({ goalDone: { goalId: "run", parts: 2 }, comm: { groupId: "other", threadId: "t-b", withBotId: "scout" } });
      expect(unread).toEqual(["chat"]);
    });
    it.each(["working", "blocked", "failed", "stopped", "limit-reached"])("stays out while the run is %s", (status) => {
      expect(world(rows, run(status)).end()).toEqual([]);
    });
    it("stays out when the lead bot spoke last", () => {
      expect(world([...rows, step("r3", { lastProgressAt: 40 })], run("completed")).end()).toEqual([]);
    });
  });
});
