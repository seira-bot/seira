import { describe, expect, it } from "vitest";
import { BOARD_DONE_MAX, BOARD_STUCK_MS, type BoardCard } from "../shared/board.ts";
import { boardView, type BoardSources, type BoardViewer, withStatusLines } from "./board.ts";

const NOW = 1_800_000_000_000;
const MIN = 60_000;
type Handoff = ReturnType<BoardSources["handoffs"]>[number];
type Thread = BoardSources["threads"][number]["task"];

const everyone: BoardViewer = { thread: () => true, bot: () => true, audience: () => true, routine: () => true };
const root = (id: string, over: Partial<Handoff> = {}): Handoff => ({
  id, rootId: id, threadId: `t-${id}`, botId: "lead", text: `Instructions around ${id}`, asked: `Start ${id}`, createdAt: NOW - 90 * MIN, status: "source", result: "", mode: "work", ...over,
});
/** A hand-off of `rootId`, from the root itself unless `parentId` names another hand-off. */
const part = (id: string, rootId: string, over: Partial<Handoff> = {}): Handoff => ({
  id, rootId, parentId: rootId, threadId: `t-${id}`, botId: "scout", text: `Do ${id}`, createdAt: NOW - 60 * MIN, status: "running", result: "", mode: "work", ...over,
});
const chat = (threadId: string, over: Partial<Thread> = {}) => ({ botId: "lead", task: { threadId, title: "Launch", createdAt: NOW - 95 * MIN, tracked: true as const, updatedAt: NOW - 50 * MIN, ...over } });
const view = (handoffs: Handoff[], more: Partial<BoardSources> = {}, viewer = everyone, goals = true) =>
  boardView({ handoffs: () => handoffs, threads: [], runs: () => [], ...more }, viewer, NOW, { goals });
const goal = (cards: readonly BoardCard[], id: string) => cards.find((card) => card.id === `goal:${id}`);
const alone = (cards: readonly BoardCard[]) => cards.filter((card) => !card.parentCardId).map((card) => card.id);

describe("goal cards", () => {
  it("puts a chain of hand-offs under one parent, however deep, and a second goal under its own", () => {
    const { cards } = view([
      root("r"), part("a", "r", { status: "completed" }), part("b", "r", { parentId: "a" }), part("c", "r", { parentId: "b", status: "queued" }),
      root("q"), part("d", "q"),
    ]);
    expect(alone(cards).sort()).toEqual(["goal:q", "goal:r"]);
    expect(cards.filter((card) => card.parentCardId === "goal:r").map((card) => card.id).sort()).toEqual(["handoff:a", "handoff:b", "handoff:c"]);
    expect(goal(cards, "r")).toMatchObject({ kind: "goal", title: "Start r", botId: "lead", threadId: "t-r", column: "working", state: "running", children: { done: 1, total: 3 }, createdAt: NOW - 60 * MIN });
  });

  it("puts the chains of every turn of a goal run under one parent with the goal's own words", () => {
    const asked: string[] = [];
    const turn = { goalRunId: "run-1", groupId: "room", threadId: "t-room", text: "Step instructions" };
    const { cards } = view([
      root("one", turn), part("a", "one", { status: "completed" }), part("b", "one", { parentId: "a" }),
      root("two", { ...turn, botId: "mate" }), part("c", "two"),
    ], { goalRun: (threadId, runId) => { asked.push(`${threadId} ${runId}`); return { goal: "Ship the **launch**", coordinatorBotId: "chief", status: "completed" }; } });
    expect(alone(cards)).toEqual(["goal:run-1"]);
    expect(goal(cards, "run-1")).toMatchObject({ title: "Ship the launch", botId: "chief", groupId: "room", threadId: "t-room", children: { done: 1, total: 3 } });
    expect(asked).toEqual(["t-room run-1"]);
  });

  it("never takes the instructions around the person's words for a title", () => {
    const title = (over: Partial<Handoff>, more: Partial<BoardSources> = {}) => view([root("r", over), part("a", "r")], more).cards.find((card) => card.kind === "goal")?.title;
    expect(title({ asked: "Compare the prices\nin a table" })).toBe("Compare the prices");
    expect(title({ asked: undefined }), "a message without text").toBe("Do a");
    expect(title({ goalRunId: "run-1" }, { goalRun: () => undefined }), "a goal run whose card is gone").toBe("Do a");
  });

  it("keeps a goal run in Working between two hand-offs, but below a question", () => {
    const at = (status: string, over: Partial<Handoff>) => goal(view([root("r", { goalRunId: "run-1" }), part("a", "r", over)], { goalRun: () => ({ goal: "Ship", coordinatorBotId: "lead", status }) }).cards, "run-1");
    expect(at("working", { status: "completed" })).toMatchObject({ column: "working", state: "running", children: { done: 1, total: 1 } });
    expect(at("working", { status: "waiting", question: "Which plan?" })).toMatchObject({ column: "needs-you", state: "needs-input" });
    expect(at("completed", { status: "completed" })?.column).toBe("done");
  });

  it("takes its state and its time from the newest part, the conversation included", () => {
    const rows = [root("r"), part("old", "r", { startedAt: NOW - 40 * MIN }), part("new", "r", { status: "waiting", startedAt: NOW - 30 * MIN }), part("q", "r", { status: "queued" })];
    expect(goal(view(rows).cards, "r")).toMatchObject({ state: "waiting-teammate", updatedAt: NOW - 30 * MIN });
    expect(goal(view(rows, { threads: [chat("t-r", { activity: "working", updatedAt: NOW - MIN })] }).cards, "r")).toMatchObject({ state: "running", updatedAt: NOW - MIN });
  });

  it("goes to Needs you with a conversation that made no progress for a day, and back to Done when it moves", () => {
    const old = NOW - BOARD_STUCK_MS - 60 * MIN;
    const at = (updatedAt: number) => view([root("r", { createdAt: old }), part("a", "r", { status: "completed", createdAt: old, startedAt: old })], { threads: [chat("t-r", { createdAt: old, updatedAt })] }).cards;
    expect(goal(at(old), "r")).toMatchObject({ column: "needs-you", state: "waiting-on-you", children: { done: 1, total: 1 } });
    expect(at(old).find((card) => card.id === "thread:t-r")).toMatchObject({ column: "needs-you", stuck: true, parentCardId: "goal:r" });
    expect(goal(at(NOW - MIN), "r")?.column).toBe("done");
  });

  it("leaves out the name of a lead that the viewer may not see, in a conversation that they may (security)", () => {
    const hides = (hidden: string): BoardViewer => ({ ...everyone, bot: (id) => id !== hidden });
    const run = { goalRun: () => ({ goal: "Ship", coordinatorBotId: "chief", status: "completed" }) };
    expect(goal(view([root("r"), part("a", "r")], {}, hides("lead")).cards, "r")).toMatchObject({ title: "Start r", threadId: "t-r", botId: "" });
    expect(goal(view([root("r", { goalRunId: "run-1" }), part("a", "r")], run, hides("chief")).cards, "run-1")?.botId).toBe("");
  });

  it("finds the goal of work whose first turn ended before the window", () => {
    const { cards } = view([part("a", "old")], { handoff: (id) => (id === "old" ? root("old", { goalRunId: "run-9" }) : undefined) });
    expect(alone(cards)).toEqual(["goal:run-9"]);
    expect(alone(view([part("a", "old")]).cards), "a root that is gone").toEqual(["goal:old"]);
  });

  it("sits in the column of its most urgent part: Needs you, Working, To do, Done", () => {
    const states: Handoff[] = [
      part("done", "r", { status: "completed" }), part("todo", "r", { status: "queued" }), part("work", "r"), part("ask", "r", { status: "waiting", question: "Which plan?" }),
    ];
    const columns = states.map((_, index) => goal(view([root("r"), ...states.slice(0, index + 1)]).cards, "r"));
    expect(columns.map((card) => [card?.column, card?.state])).toEqual([["done", "completed"], ["todo", "queued"], ["working", "running"], ["needs-you", "needs-input"]]);
    expect(columns[1]?.group).toBe("next");
  });

  it("shows the question of a part as its status line, before a newer failure", () => {
    const { cards } = view([
      root("r"), part("ask", "r", { status: "waiting", question: "Which **plan**?\nPro or Team" }), part("bad", "r", { status: "failed", result: "No access", startedAt: NOW }),
    ]);
    expect(goal(cards, "r")).toMatchObject({ state: "needs-input", statusLine: "Which plan? Pro or Team" });
    expect(goal(view([root("r"), part("bad", "r", { status: "failed", result: "No access" })]).cards, "r")).toMatchObject({ state: "failed", statusLine: "No access" });
  });

  it("leaves a hidden part out of the list, the count, the column and the time (security)", () => {
    const rows = [root("r"), part("open", "r"), part("hid", "r", { status: "waiting", question: "The secret?", startedAt: NOW })];
    const { cards } = view(rows, {}, { ...everyone, thread: (id) => id !== "t-hid" });
    expect(cards.map((card) => card.id).sort()).toEqual(["goal:r", "handoff:open"]);
    expect(goal(cards, "r")).toMatchObject({ column: "working", children: { done: 0, total: 1 }, updatedAt: NOW - 60 * MIN });
    expect(JSON.stringify(cards)).not.toContain("secret");
    expect(view(rows, {}, { ...everyone, thread: (id) => id === "t-r" }).cards, "no parent when every part is hidden").toEqual([]);
  });

  it("gives nothing of a first turn that the viewer may not see (security)", () => {
    const rows = [root("r", { text: "The secret plan", asked: "The secret plan", goalRunId: "run-1", groupId: "g-secret" }), part("b", "r", { createdAt: NOW - 5 * MIN }), part("a", "r")];
    const { cards } = view(rows, { goalRun: () => { throw new Error("asked for the words of a hidden goal"); } }, { thread: (id) => id !== "t-r", bot: (id) => id !== "lead", audience: () => true, routine: () => true });
    const card = goal(cards, "run-1")!;
    expect(card).toMatchObject({ title: "Do a", botId: "", children: { done: 0, total: 2 } });
    expect(card).not.toHaveProperty("threadId");
    expect(card).not.toHaveProperty("groupId");
    expect(JSON.stringify(cards)).not.toMatch(/secret|lead/);
  });

  it("takes the card of the conversation into its newest goal, which its question or its turn moves", () => {
    const rows = [root("old", { threadId: "t-chat" }), part("a", "old", { status: "completed", createdAt: NOW - 80 * MIN }), root("new", { threadId: "t-chat" }), part("b", "new", { status: "completed" })];
    const columnsWith = (over: Partial<Thread>) => {
      const { cards } = view(rows, { threads: [chat("t-chat", over)] });
      expect(alone(cards).sort()).toEqual(["goal:new", "goal:old"]);
      expect(cards.find((card) => card.id === "thread:t-chat")?.parentCardId).toBe("goal:new");
      expect(goal(cards, "new")?.children).toEqual({ done: 1, total: 1 });
      return [goal(cards, "old")?.column, goal(cards, "new")?.column];
    };
    expect(columnsWith({})).toEqual(["done", "done"]);
    expect(columnsWith({ activity: "working" })).toEqual(["done", "working"]);
    expect(columnsWith({ activity: "waiting-on-you" })).toEqual(["done", "needs-you"]);
    expect(alone(view([], { threads: [chat("t-chat")] }).cards), "a conversation without hand-offs").toEqual(["thread:t-chat"]);
  });

  it("gives the bot's newest words to the goal of the conversation, but never over a question", () => {
    const words = (rows: Handoff[]) => goal(withStatusLines(view(rows, { threads: [chat("t-r")] }), () => "Two of three are in").cards, "r")?.statusLine;
    expect(words([root("r"), part("a", "r")])).toBe("Two of three are in");
    expect(words([root("r"), part("a", "r", { status: "waiting", question: "Which plan?" })])).toBe("Which plan?");
  });

  it("counts goals, not their parts, against the limit of Done, and drops the parts with their goal", () => {
    const rows = Array.from({ length: BOARD_DONE_MAX + 1 }, (_, n) => [root(`r${n}`), ...["a", "b"].map((name) => part(`${name}${n}`, `r${n}`, { status: "completed", startedAt: NOW - n * 1000 }))]).flat();
    const { cards } = view(rows);
    expect(alone(cards)).toHaveLength(BOARD_DONE_MAX);
    expect(cards).toHaveLength(BOARD_DONE_MAX * 3);
    expect(cards.some((card) => card.id === `handoff:a${BOARD_DONE_MAX}`)).toBe(false);
  });

  it("gives an app that does not ask every hand-off as a card, and no parent", () => {
    const rows = [root("r", { threadId: "t-chat" }), part("a", "r"), part("b", "r", { status: "failed" })];
    const { cards } = view(rows, { threads: [chat("t-chat")], handoff: () => { throw new Error("not asked"); }, goalRun: () => { throw new Error("not asked"); } }, everyone, false);
    expect(cards.map((card) => card.id)).toEqual(["thread:t-chat", "handoff:a", "handoff:b"]);
    expect(JSON.stringify(cards)).not.toMatch(/goal|parentCardId/);
  });
});
