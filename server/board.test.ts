import { describe, expect, it } from "vitest";
import { BOARD_COMING_UP_MS, BOARD_DONE_MAX, BOARD_DONE_WINDOW_MS, BOARD_IDLE_DONE_MS, BOARD_STATUS_CHARS, BOARD_STUCK_MS, BOARD_TITLE_CHARS } from "../shared/board.ts";
import type { BoardClosure } from "./board-closed.ts";
import { boardView, botMayClose, type BoardSources, type BoardViewer, latestProgress, waitingCards, withStatusLines } from "./board.ts";
import type { Message } from "./store.ts";
import { WORKFLOW_TIME_WAIT, workflowBotWait } from "./workflows/rest-text.ts";
import { ROUTINE_HANDOFF_WAIT } from "../shared/routines.ts";

const NOW = 1_800_000_000_000;
const HOUR = 3_600_000;
type Handoff = ReturnType<BoardSources["handoffs"]>[number];
type Thread = BoardSources["threads"][number]["task"];
type Run = ReturnType<BoardSources["runs"]>[number];

const everyone: BoardViewer = { thread: () => true, bot: () => true, audience: () => true, routine: () => true };
const handoff = (over: Partial<Handoff> & { id: string }): Handoff => ({
  rootId: "root", parentId: "root", threadId: `t-${over.id}`, botId: "scout", text: "Find the numbers", createdAt: NOW - 5 * HOUR,
  status: "running", result: "", mode: "work", ...over,
});
const thread = (over: Partial<Thread> & { threadId: string }): Thread => ({ title: "Chat", createdAt: NOW - 9 * HOUR, tracked: true, ...over });
const run = (over: Partial<Run> & { id: string }): Run => ({
  routineId: "r1", routineName: "Daily digest", botId: "atlas", status: "queued", scheduledFor: NOW - HOUR, ...over,
});
const board = (sources: Partial<{ handoffs: Handoff[]; threads: Array<{ botId: string; task: Thread }>; runs: Run[] }>, viewer = everyone) =>
  boardView({ handoffs: () => sources.handoffs ?? [], threads: sources.threads ?? [], runs: () => sources.runs ?? [] }, viewer, NOW).cards;
const one = (h: Handoff) => board({ handoffs: [h] })[0];

describe("hand-off cards", () => {
  it("puts a queued hand-off in To do", () => {
    expect(one(handoff({ id: "a", status: "queued" }))).toMatchObject({ id: "handoff:a", kind: "handoff", column: "todo", state: "queued", botId: "scout", threadId: "t-a" });
  });

  it("names the hand-offs it waits for that are not done, and only those that the viewer may see (security)", () => {
    const rows = [handoff({ id: "a" }), handoff({ id: "done", status: "completed" }), handoff({ id: "secret" }), handoff({ id: "b", status: "queued", waitsFor: ["a", "done", "secret", "gone"] }),
      handoff({ id: "c", status: "waiting", question: "Start it?", waitsFor: ["done"] })];
    const viewer = { ...everyone, thread: (id: string) => id !== "t-secret" };
    const cards = board({ handoffs: rows }, viewer);
    expect(cards.find((card) => card.id === "handoff:b")!.waitsFor).toEqual(["handoff:a"]);
    expect(cards.find((card) => card.id === "handoff:c")).toMatchObject({ column: "needs-you", waitsFor: [], notDone: [] });
    expect(cards.find((card) => card.id === "handoff:a")).not.toHaveProperty("waitsFor");
  });

  it("names the work that was not done to a hand-off that waits for the person, never one the viewer may not see", () => {
    const rows = [handoff({ id: "failed", status: "failed", text: "Research" }), handoff({ id: "stopped", status: "cancelled", text: "Prices" }), handoff({ id: "done", status: "completed", text: "Header" }),
      handoff({ id: "open", text: "Draft" }), handoff({ id: "secret", status: "failed", text: "Salaries" }),
      handoff({ id: "b", status: "waiting", question: "Start it?", waitsFor: ["failed", "stopped", "done", "open", "secret", "gone"] }), handoff({ id: "c", status: "queued", waitsFor: ["failed"] })];
    const cards = board({ handoffs: rows }, { ...everyone, thread: (id: string) => id !== "t-secret" });
    expect(cards.find((card) => card.id === "handoff:b")!.notDone).toEqual(["Research", "Prices"]);
    expect(cards.find((card) => card.id === "handoff:c")).not.toHaveProperty("notDone");
  });

  it("puts a running or resumed hand-off in Working", () => {
    expect(one(handoff({ id: "a", status: "running" }))).toMatchObject({ column: "working", state: "running" });
    expect(one(handoff({ id: "b", status: "resume" }))).toMatchObject({ column: "working", state: "running" });
  });

  it("asks the person when a waiting hand-off has a question and nobody else decides it", () => {
    expect(one(handoff({ id: "a", status: "waiting", question: "Which list?" }))).toMatchObject({ column: "needs-you", state: "needs-input", question: "Which list?" });
  });

  it("keeps a waiting hand-off in Working when it waits on a teammate or its requester decides", () => {
    expect(one(handoff({ id: "a", status: "waiting" }))).toMatchObject({ column: "working", state: "waiting-teammate" });
    expect(one(handoff({ id: "b", status: "waiting", question: "Ok?", decide: {} }))).toMatchObject({ column: "working", state: "waiting-teammate" });
  });

  it("puts a failed hand-off in Needs you with its own words", () => {
    expect(one(handoff({ id: "a", status: "failed", outcomeDetail: "Tool **crashed**", result: "ignored" }))).toMatchObject({ column: "needs-you", state: "failed", error: "Tool crashed" });
    expect(one(handoff({ id: "b", status: "failed", result: "It broke" }))).toMatchObject({ error: "It broke" });
  });

  it("puts a completed hand-off in Done with its result", () => {
    expect(one(handoff({ id: "a", status: "completed", result: "All done" }))).toMatchObject({ column: "done", state: "completed", result: "All done" });
  });

  it("skips roots, sources, cancelled, notify and status-only hand-offs", () => {
    const { parentId: _p, ...root } = handoff({ id: "root" });
    expect(board({ handoffs: [
      root, handoff({ id: "s", status: "source" }), handoff({ id: "c", status: "cancelled" }),
      handoff({ id: "n", mode: "notify" }), handoff({ id: "o", statusOnly: true }),
    ] })).toEqual([]);
  });

  it("titles a card from the first non-empty line, cleaned and cut", () => {
    expect(one(handoff({ id: "a", text: "\n\n## **Plan** the `launch`\nmore" })).title).toBe("Plan the launch");
    const long = one(handoff({ id: "b", text: "x".repeat(300) }));
    expect(long.title).toHaveLength(BOARD_TITLE_CHARS);
    expect(long.title.endsWith("…")).toBe(true);
  });

  it("names the bot that handed the work over and uses the latest progress time", () => {
    const card = board({ handoffs: [
      handoff({ id: "root", botId: "atlas", status: "running" }),
      handoff({ id: "a", parentId: "root", createdAt: 1, startedAt: 2, lastProgressAt: 3 }),
    ] }).find((c) => c.id === "handoff:a");
    expect(card).toMatchObject({ fromBotId: "atlas", createdAt: 1, updatedAt: 3 });
    expect(one(handoff({ id: "b", createdAt: 1, startedAt: 2 }))?.updatedAt).toBe(2);
  });
});

describe("conversation cards", () => {
  const threads = (...tasks: Thread[]) => tasks.map((task) => ({ botId: "atlas", task }));

  it("maps activity and closing to columns", () => {
    const cards = board({ threads: threads(
      thread({ threadId: "w", activity: "working", updatedAt: NOW - 1 }),
      thread({ threadId: "y", activity: "waiting-on-you", updatedAt: NOW - 2 }),
      thread({ threadId: "c", closedBy: { at: NOW - 3 } }),
      thread({ threadId: "t", activity: "idle", waitingForTeammates: true, updatedAt: NOW - 4 }),
      thread({ threadId: "i", activity: "idle", updatedAt: NOW - 5 }),
    ) });
    expect(cards.map((c) => [c.id, c.column, c.state, c.updatedAt])).toEqual([
      ["thread:w", "working", "running", NOW - 1],
      ["thread:t", "working", "waiting-teammate", NOW - 4],
      ["thread:i", "working", "running", NOW - 5],
      ["thread:y", "needs-you", "waiting-on-you", NOW - 2],
      ["thread:c", "done", "closed", NOW - 3],
    ]);
  });

  it("leaves out a conversation that is not tracked, unless it waits on the person", () => {
    const plain = (over: Partial<Thread> & { threadId: string }) => thread({ tracked: undefined, updatedAt: NOW - HOUR, ...over });
    const view = boardView({ handoffs: () => [], runs: () => [], threads: threads(
      plain({ threadId: "w", activity: "working" }), plain({ threadId: "i", activity: "idle" }), plain({ threadId: "t", waitingForTeammates: true }),
      plain({ threadId: "c", closedBy: { at: NOW - HOUR } }), plain({ threadId: "o", updatedAt: NOW - BOARD_IDLE_DONE_MS }),
      plain({ threadId: "y", activity: "waiting-on-you" }), thread({ threadId: "z", activity: "waiting-on-you", updatedAt: NOW - 2 * HOUR }),
    ) }, everyone, NOW);
    expect(view.cards.map((c) => [c.id, c.column])).toEqual([["thread:y", "needs-you"], ["thread:z", "needs-you"]]);
    expect(waitingCards(view)).toHaveLength(2);
  });

  it("keeps a turn without a signal and one that waits for the computer in Working for a day, and never in Done", () => {
    for (const activity of ["working", "no-signal", "parked.computer"]) {
      const at = (updatedAt: number) => board({ threads: threads(thread({ threadId: "w", activity, updatedAt })) })[0];
      expect(at(NOW - BOARD_STUCK_MS + 1), activity).toMatchObject({ column: "working", state: "running" });
      expect(at(NOW - BOARD_STUCK_MS + 1), activity).not.toHaveProperty("idle");
      expect(at(NOW - 5 * BOARD_IDLE_DONE_MS), activity).toMatchObject({ column: "needs-you", stuck: true });
    }
  });

  it("marks a conversation with nothing going on as idle, and moves it to Done after three days", () => {
    const at = (updatedAt: number, over: Partial<Thread> = {}) => board({ threads: threads(thread({ threadId: "i", updatedAt, ...over })) })[0];
    expect(at(NOW - BOARD_STUCK_MS + 1)).toMatchObject({ column: "working", idle: true });
    expect(at(NOW - BOARD_IDLE_DONE_MS + 1)).toMatchObject({ column: "needs-you", stuck: true });
    const done = at(NOW - BOARD_IDLE_DONE_MS);
    expect(done).toMatchObject({ column: "done", state: "completed", rested: true, updatedAt: NOW });
    expect(done).not.toHaveProperty("idle");
    expect(done).not.toHaveProperty("stuck");
    expect(at(NOW - BOARD_IDLE_DONE_MS, { waitingForTeammates: true })).toMatchObject({ column: "needs-you", stuck: true });
    expect(at(NOW - BOARD_IDLE_DONE_MS, { activity: "waiting-on-you" })).toMatchObject({ column: "needs-you" });
  });

  it("brings a card back to Working with a new message, and drops it seven days after it went to Done", () => {
    const at = (updatedAt: number) => board({ threads: threads(thread({ threadId: "i", updatedAt })) }).map((c) => c.column);
    expect(at(NOW - 2 * BOARD_IDLE_DONE_MS)).toEqual(["done"]);
    expect(at(NOW)).toEqual(["working"]);
    expect(at(NOW - BOARD_IDLE_DONE_MS - BOARD_DONE_WINDOW_MS)).toEqual(["done"]);
    expect(at(NOW - BOARD_IDLE_DONE_MS - BOARD_DONE_WINDOW_MS - 1)).toEqual([]);
  });

  it("keeps a conversation that was closed by hand in Done when its bot goes idle, until a newer message", () => {
    const at = (updatedAt: number, over: Partial<Thread> = {}) => boardView({
      handoffs: () => [], runs: () => [], threads: threads(thread({ threadId: "i", updatedAt, ...over })),
      closed: () => ({ at: NOW - HOUR, by: { kind: "person", name: "Ada" } }),
    }, everyone, NOW).cards[0];
    expect(at(NOW - 2 * HOUR)).toMatchObject({ column: "done", state: "closed", closedBy: { kind: "person", name: "Ada" } });
    expect(at(NOW - 2 * HOUR)).not.toHaveProperty("idle");
    expect(at(NOW - 2 * HOUR, { activity: "working" })).toMatchObject({ column: "working" });
    expect(at(NOW - 1)).toMatchObject({ column: "working", idle: true });
    // Longer ago than the days after which an idle conversation goes to Done by itself.
    expect(at(NOW - 4 * 24 * HOUR)).toMatchObject({ column: "done", state: "closed", updatedAt: NOW - HOUR, closedBy: { kind: "person", name: "Ada" } });
  });

  it("drops a conversation closed by hand from Done with the day it was closed, not with its last message", () => {
    const day = 24 * HOUR;
    const at = (closedAt: number) => boardView({
      handoffs: () => [], runs: () => [], threads: threads(thread({ threadId: "i", updatedAt: closedAt - 1 })),
      closed: () => ({ at: closedAt, by: { kind: "person", name: "Ada" } }),
    }, everyone, NOW).cards;
    expect(at(NOW - 6 * day)).toMatchObject([{ state: "closed", updatedAt: NOW - 6 * day }]);
    expect(at(NOW - 8 * day)).toEqual([]);
  });

  it("keeps a conversation in Working while its bot waits for a page, a file or a program", () => {
    const row = thread({ threadId: "i", updatedAt: NOW - 5 * 24 * HOUR });
    const at = (waits: string[]) => boardView({ handoffs: () => [], runs: () => [], threads: threads(row), openWaits: () => waits.map((threadId) => ({ threadId, errors: 0 })) }, everyone, NOW).cards[0];
    expect(at(["i"])).toMatchObject({ column: "working", idle: true });
    expect(at(["other"])).toMatchObject({ column: "done", state: "completed" });
  });

  it("says that tracked work is stuck after 24 hours without progress, and stops with the next message", () => {
    const view = (updatedAt: number, over: Partial<Thread> = {}) => boardView({ handoffs: () => [], runs: () => [], threads: threads(thread({ threadId: "i", updatedAt, ...over })) }, everyone, NOW);
    const [card] = view(NOW - BOARD_STUCK_MS).cards;
    expect(card).toMatchObject({ id: "thread:i", column: "needs-you", state: "waiting-on-you", stuck: true, updatedAt: NOW - BOARD_STUCK_MS });
    expect(card).not.toHaveProperty("idle");
    expect(waitingCards(view(NOW - BOARD_STUCK_MS))).toHaveLength(1);
    expect(waitingCards(view(NOW - BOARD_STUCK_MS + 1))).toEqual([]);
    expect(waitingCards(view(NOW - 1))).toEqual([]);
    expect(view(NOW - BOARD_STUCK_MS, { tracked: undefined }).cards).toEqual([]);
    expect(view(NOW - BOARD_STUCK_MS, { closedBy: { at: NOW - HOUR } }).cards[0]).toMatchObject({ column: "done", state: "closed" });
    expect(view(NOW - BOARD_STUCK_MS, { activity: "waiting-on-you" }).cards[0]).not.toHaveProperty("stuck");
  });

  it("keeps a stuck conversation dismissed until it moves again and stops once more", () => {
    const at = (updatedAt: number, over: Partial<Thread> = {}) => boardView({
      handoffs: () => [], runs: () => [], threads: threads(thread({ threadId: "i", updatedAt, ...over })),
      closed: () => ({ at: NOW - 30 * HOUR, by: { kind: "person", name: "Ada" } }),
    }, everyone, NOW).cards[0];
    for (const activity of ["idle", "working"]) {
      expect(at(NOW - 40 * HOUR, { activity })).toMatchObject({ column: "done", state: "closed" });
      expect(at(NOW - 40 * HOUR, { activity })).not.toHaveProperty("stuck");
      expect(at(NOW - 2 * HOUR, { activity })).toMatchObject({ column: "working" });
      expect(at(NOW - 26 * HOUR, { activity })).toMatchObject({ column: "needs-you", stuck: true });
    }
  });

  it("does not call a conversation stuck while its wait is healthy, and does when the checks keep failing", () => {
    const at = (days: number, ...waits: Array<{ threadId: string; errors: number }>) => boardView({
      handoffs: () => [], runs: () => [], threads: threads(thread({ threadId: "i", updatedAt: NOW - days * 24 * HOUR })), openWaits: () => waits,
    }, everyone, NOW).cards[0];
    expect(at(2, { threadId: "i", errors: 6 })).toMatchObject({ column: "working", idle: true });
    expect(at(2, { threadId: "other", errors: 0 })).toMatchObject({ stuck: true });
    expect(at(2, { threadId: "i", errors: 7 })).toMatchObject({ stuck: true });
    expect(at(5, { threadId: "i", errors: 7 }), "an open wait keeps it out of Done").toMatchObject({ stuck: true });
    for (const failing of [[7, 0], [0, 7]]) expect(at(2, ...failing.map((errors) => ({ threadId: "i", errors })))).toMatchObject({ column: "working" });
  });

  it("counts a teammate's progress as progress, at any depth, and leaves a teammate's question to its own card", () => {
    const old = NOW - 3 * 24 * HOUR;
    const at = (leaf: Partial<Handoff>, over: Partial<Thread> = {}) => boardView({
      runs: () => [], threads: threads(thread({ threadId: "i", updatedAt: old, waitingForTeammates: true, ...over })),
      handoffs: () => [
        handoff({ id: "root", parentId: undefined, threadId: "i", status: "source", createdAt: old, lastProgressAt: old }),
        handoff({ id: "mid", parentId: "root", status: "waiting", createdAt: old, lastProgressAt: old }),
        handoff({ id: "leaf", parentId: "mid", createdAt: old, lastProgressAt: old, ...leaf }),
        handoff({ id: "elsewhere", parentId: "another", createdAt: old, lastProgressAt: NOW }),
      ],
    }, everyone, NOW).cards.find((card) => card.id === "thread:i");
    expect(at({ lastProgressAt: NOW - HOUR })).toMatchObject({ column: "working", state: "waiting-teammate" });
    expect(at({ lastProgressAt: NOW - 25 * HOUR })).toMatchObject({ column: "needs-you", stuck: true, updatedAt: NOW - 25 * HOUR });
    expect(at({ status: "waiting", question: "Which list?" })).toMatchObject({ column: "working" });
    expect(at({ status: "waiting", question: "Ok?", decide: {} })).toMatchObject({ stuck: true });
  });

  it("finds a teammate's open work under turns that ended before the Board's window", () => {
    const old = NOW - 8 * 24 * HOUR;
    const gone = new Map([
      handoff({ id: "root", parentId: undefined, threadId: "i", status: "completed", createdAt: old }),
      handoff({ id: "mid", parentId: "root", status: "completed", createdAt: old }),
    ].map((row) => [row.id, row]));
    const at = (leaf: Partial<Handoff>) => boardView({
      runs: () => [], threads: threads(thread({ threadId: "i", updatedAt: old, waitingForTeammates: true })),
      handoffs: () => [handoff({ id: "leaf", parentId: "mid", createdAt: old, lastProgressAt: old, ...leaf })], handoff: (id) => gone.get(id),
    }, everyone, NOW).cards.find((card) => card.id === "thread:i");
    expect(at({ lastProgressAt: NOW - HOUR })).toMatchObject({ column: "working" });
    expect(at({ status: "waiting", question: "Which list?" })).toMatchObject({ column: "working" });
    expect(at({})).toMatchObject({ stuck: true });
  });

  it("gives a stuck conversation no time of work that the viewer may not see (security)", () => {
    const old = NOW - 40 * HOUR;
    const at = (viewer: BoardViewer) => boardView({
      runs: () => [], threads: threads(thread({ threadId: "i", updatedAt: old, waitingForTeammates: true })),
      handoffs: () => [
        handoff({ id: "root", parentId: undefined, threadId: "i", status: "source", createdAt: old }),
        handoff({ id: "leaf", parentId: "root", createdAt: old, lastProgressAt: NOW - 25 * HOUR }),
      ],
    }, viewer, NOW).cards.find((card) => card.id === "thread:i");
    expect(at(everyone)).toMatchObject({ stuck: true, updatedAt: NOW - 25 * HOUR });
    expect(at({ ...everyone, thread: (id) => id === "i" })).toMatchObject({ stuck: true, updatedAt: old });
  });

  it("is not stuck while a teammate waits for a page or has a card open for the person, and is once that work ended", () => {
    const old = NOW - 3 * 24 * HOUR;
    const at = (over: { errors?: number; activity?: string; status?: Handoff["status"] }) => boardView({
      runs: () => [], openWaits: () => (over.errors === undefined ? [] : [{ threadId: "t-leaf", errors: over.errors }]),
      threads: threads(thread({ threadId: "i", updatedAt: old, waitingForTeammates: true }), thread({ threadId: "t-leaf", tracked: undefined, updatedAt: old, activity: over.activity })),
      handoffs: () => [
        handoff({ id: "root", parentId: undefined, threadId: "i", status: "source", createdAt: old }),
        handoff({ id: "leaf", parentId: "root", createdAt: old, status: over.status ?? "running" }),
      ],
    }, everyone, NOW).cards.find((card) => card.id === "thread:i");
    expect(at({})).toMatchObject({ stuck: true });
    expect(at({ errors: 0 })).toMatchObject({ column: "working" });
    expect(at({ errors: 0, status: "completed" })).toMatchObject({ column: "working" });
    expect(at({ errors: 7 })).toMatchObject({ stuck: true });
    expect(at({ activity: "waiting-on-you" })).toMatchObject({ column: "working" });
    expect(at({ activity: "waiting-on-you", status: "completed" })).toMatchObject({ stuck: true });
  });

  it("lets an idle conversation rest in Done three days after its own last message, whenever a teammate finished", () => {
    const [card] = boardView({ runs: () => [], threads: threads(thread({ threadId: "i", updatedAt: NOW - 4 * 24 * HOUR })), handoffs: () => [
      handoff({ id: "root", parentId: undefined, threadId: "i", status: "source" }),
      handoff({ id: "leaf", parentId: "root", status: "completed", mode: "notify", lastProgressAt: NOW - 2 * 24 * HOUR }),
    ] }, everyone, NOW).cards;
    expect(card).toMatchObject({ id: "thread:i", column: "done", state: "completed" });
  });

  it("leaves a snoozed conversation quiet", () => {
    const at = (snoozedUntil?: number) => board({ threads: threads(thread({ threadId: "i", updatedAt: NOW - 30 * HOUR, snoozedUntil })) })[0];
    expect(at(NOW + HOUR)).toMatchObject({ column: "working" });
    expect(at(0)).toMatchObject({ column: "working" });
    expect(at()).toMatchObject({ stuck: true });
  });

  it("says which conversation waits on the person without being tracked", () => {
    const at = (tracked: true | undefined) => board({ threads: threads(thread({ threadId: "y", activity: "waiting-on-you", tracked })) })[0];
    expect(at(undefined)).toMatchObject({ column: "needs-you", untracked: true });
    expect(at(true)).not.toHaveProperty("untracked");
  });

  it("asks for the newest words only for the conversations it shows", () => {
    const asked: string[] = [];
    const progress = (id: string) => { asked.push(id); return id === "a" ? "Comparing prices" : undefined; };
    const view = boardView({
      handoffs: () => [handoff({ id: "h" })], runs: () => [], progress,
      threads: threads(thread({ threadId: "a", activity: "working" }), thread({ threadId: "b", updatedAt: NOW - HOUR }), thread({ threadId: "x", tracked: undefined }), thread({ threadId: "hid" })),
    }, { ...everyone, thread: (id) => id !== "hid" }, NOW);
    expect(asked).toEqual([]);
    const { cards } = withStatusLines(view, progress);
    expect(asked.sort()).toEqual(["a", "b"]);
    expect(cards.find((c) => c.id === "thread:a")).toMatchObject({ statusLine: "Comparing prices" });
    expect(cards.filter((c) => "statusLine" in c)).toHaveLength(1);
  });

  it("uses the creation time when a conversation has no newer message and allows an empty title", () => {
    expect(board({ threads: threads(thread({ threadId: "w", activity: "working", title: "" })) })[0]).toMatchObject({ title: "", updatedAt: NOW - 9 * HOUR });
  });

  it("skips routine results, archived conversations and threads another card already shows", () => {
    const cards = board({
      handoffs: [handoff({ id: "a", threadId: "dup1" })],
      runs: [run({ id: "r", status: "running", threadId: "dup2" })],
      threads: threads(
        thread({ threadId: "dup1", activity: "working" }), thread({ threadId: "dup2", activity: "working" }),
        thread({ threadId: "x", activity: "working", routineRunId: "r" }), thread({ threadId: "y", activity: "working", archivedAt: 1 }),
        thread({ threadId: "ok", activity: "working" }),
      ),
    });
    expect(cards.map((c) => c.id).sort()).toEqual(["handoff:a", "thread:ok"]);
  });
});

describe("the newest words of a bot", () => {
  const rows = (...list: Partial<Message>[]) => {
    const messages = list.map((row, index) => ({ id: `m${index}`, parentId: index ? `m${index - 1}` : null, role: "bot", kind: "text", at: index, ...row }) as Message);
    return { messages, activeLeafId: messages.at(-1)?.id ?? null };
  };

  it("takes the first line of the newest text, past steps and side questions", () => {
    expect(latestProgress(rows({ role: "user", text: "Go" }, { text: "Old" }, { text: "\n## Comparing **3** pages\nmore" }, { kind: "activity" }, { role: "user", text: "why?", aside: true })))
      .toBe("Comparing 3 pages");
    expect(latestProgress(rows({ text: "x".repeat(500) }))).toHaveLength(BOARD_STATUS_CHARS);
    expect(latestProgress(rows({ text: "<!--seira-citation hidden-->Sent" }))).toBe("Sent");
    expect(latestProgress(rows({ text: "<!<!-- a -->-- b -->Sent" }))).toBe("Sent");
  });

  it("takes neither a notice about a wait nor a teammate's words", () => {
    expect(latestProgress(rows({ text: "Watching the page" }, { text: "The page is up", wait: { id: "w", status: "fired" } }, { text: "From Cleo", from: { botId: "b2", name: "Cleo", avatarUrl: null } as never })))
      .toBe("Watching the page");
  });

  it("has none before the bot answers what the person wrote last, and none in an empty conversation", () => {
    expect(latestProgress(rows({ text: "Old answer" }, { role: "user", text: "Next one" }, { kind: "activity" }))).toBeUndefined();
    expect(latestProgress(rows())).toBeUndefined();
  });

  it("reads the branch that the conversation shows, also when its start is not in the rows", () => {
    const { messages } = rows({ text: "Kept", parentId: "older" }, { text: "Other branch", parentId: "older" });
    expect(latestProgress({ messages, activeLeafId: "m0" })).toBe("Kept");
    expect(latestProgress({ messages, activeLeafId: "gone" })).toBeUndefined();
  });
});

describe("automation run cards", () => {
  it("makes a card only for a run that failed or waits on the person", () => {
    const cards = board({ runs: [
      run({ id: "q", status: "queued" }), run({ id: "r", status: "running" }), run({ id: "t", status: "waiting", attention: ROUTINE_HANDOFF_WAIT }),
      run({ id: "b", status: "waiting", attention: workflowBotWait("Cleo") }), run({ id: "p", status: "waiting", attention: WORKFLOW_TIME_WAIT }),
      run({ id: "w", status: "waiting", attention: "Which list?", waitingSince: NOW - 5, startedAt: NOW - 50, threadId: "tw" }),
      run({ id: "f", status: "failed", error: "Boom", finishedAt: NOW - 10 }), run({ id: "d", status: "completed", finishedAt: NOW - 20, threadId: "tt", groupId: "g" }),
      run({ id: "c", status: "cancelled" }), run({ id: "m", status: "missed" }),
    ] });
    const by = Object.fromEntries(cards.map((c) => [c.id, c]));
    expect(Object.keys(by).sort()).toEqual(["routine:f", "routine:w"]);
    expect(by["routine:w"]).toMatchObject({ column: "needs-you", state: "waiting-on-you", title: "Daily digest", routineId: "r1", threadId: "tw", updatedAt: NOW - 5 });
    expect(by["routine:w"]).not.toHaveProperty("question");
    expect(by["routine:f"]).toMatchObject({ column: "needs-you", state: "failed", error: "Boom", updatedAt: NOW - 10 });
  });

  it("counts a run that waits on the person with the waiting cards, and a failed one not", () => {
    const view = boardView({ handoffs: () => [], threads: [], runs: () => [run({ id: "w", status: "waiting" }), run({ id: "f", status: "failed", finishedAt: NOW })] }, everyone, NOW);
    expect(waitingCards(view).map((card) => card.id)).toEqual(["routine:w"]);
  });

  it("shows a waiting run again when it waits anew after a close", () => {
    const at = (waitingSince: number) => boardView({ handoffs: () => [], threads: [], runs: () => [run({ id: "w", status: "waiting", waitingSince })],
      closed: () => ({ at: NOW - 100, by: { kind: "person", name: "Rama" } }) }, everyone, NOW).cards[0]!.column;
    expect(at(NOW - 200)).toBe("done");
    expect(at(NOW - 50)).toBe("needs-you");
  });

  it("asks for hand-offs and runs inside the window", () => {
    const asked: number[] = [];
    boardView({ handoffs: (f) => { asked.push(f); return []; }, threads: [], runs: (f) => { asked.push(f); return []; } }, everyone, NOW);
    expect(asked).toEqual([NOW - BOARD_DONE_WINDOW_MS, NOW - BOARD_DONE_WINDOW_MS]);
  });
});

describe("window, limit, order and visibility", () => {
  it("drops finished and failed work older than the window but keeps open work", () => {
    const old = NOW - BOARD_DONE_WINDOW_MS - 1;
    const cards = board({ handoffs: [
      handoff({ id: "d", status: "completed", lastProgressAt: old }), handoff({ id: "f", status: "failed", lastProgressAt: old }),
      handoff({ id: "q", status: "queued", createdAt: old }), handoff({ id: "n", status: "waiting", question: "?", lastProgressAt: old }),
      handoff({ id: "ok", status: "completed", lastProgressAt: NOW - BOARD_DONE_WINDOW_MS }),
    ] });
    expect(cards.map((c) => c.id).sort()).toEqual(["handoff:n", "handoff:ok", "handoff:q"]);
  });

  it("keeps the newest Done cards up to the limit", () => {
    const handoffs = Array.from({ length: BOARD_DONE_MAX + 5 }, (_, i) => handoff({ id: `h${i}`, status: "completed", lastProgressAt: NOW - i * 1000 }));
    const cards = board({ handoffs });
    expect(cards).toHaveLength(BOARD_DONE_MAX);
    expect(cards[0]!.id).toBe("handoff:h0");
    expect(cards.at(-1)!.id).toBe(`handoff:h${BOARD_DONE_MAX - 1}`);
  });

  it("orders by column, then newest first, with unique ids", () => {
    const cards = board({ handoffs: [
      handoff({ id: "d1", status: "completed", lastProgressAt: NOW - 1 }), handoff({ id: "n1", status: "failed", lastProgressAt: NOW - 5 }),
      handoff({ id: "w1", status: "running", lastProgressAt: NOW - 9 }), handoff({ id: "w2", status: "running", lastProgressAt: NOW - 2 }),
      handoff({ id: "t1", status: "queued", createdAt: NOW - 3 }),
    ] });
    expect(cards.map((c) => c.id)).toEqual(["handoff:t1", "handoff:w2", "handoff:w1", "handoff:n1", "handoff:d1"]);
    expect(new Set(cards.map((c) => c.id)).size).toBe(cards.length);
  });

  it("hides what the viewer may not see", () => {
    const viewer: BoardViewer = { thread: (id) => id !== "t-hidden" && id !== "hid", bot: (id) => id !== "secret", audience: () => true, routine: (r) => r.botId !== "secret" };
    const cards = board({
      handoffs: [handoff({ id: "hidden" }), handoff({ id: "shown" })],
      threads: [{ botId: "atlas", task: thread({ threadId: "hid", activity: "working" }) }, { botId: "atlas", task: thread({ threadId: "vis", activity: "working" }) }],
      runs: [run({ id: "s", botId: "secret", status: "waiting" }), run({ id: "p", botId: "atlas", status: "waiting" })],
    }, viewer);
    expect(cards.map((c) => c.id).sort()).toEqual(["handoff:shown", "routine:p", "thread:vis"]);
  });

  it("names the handing bot only when the viewer may see it", () => {
    const rows = [handoff({ id: "root", parentId: undefined, status: "source", botId: "secret" }), handoff({ id: "a" })];
    const viewer: BoardViewer = { ...everyone, bot: (id) => id !== "secret" };
    expect(board({ handoffs: rows })[0]).toMatchObject({ fromBotId: "secret" });
    expect(board({ handoffs: rows }, viewer)[0]).not.toHaveProperty("fromBotId");
  });
});

describe("cards moved to Done", () => {
  const closure = (over: Partial<BoardClosure> = {}): BoardClosure => ({ at: NOW - HOUR, by: { kind: "person", name: "Rama" }, reason: "Fixed by hand", ...over });
  const withClosures = (rows: Handoff[], closed: Record<string, BoardClosure>) =>
    boardView({ handoffs: () => rows, threads: [], runs: () => [], closed: (id) => closed[id] }, everyone, NOW).cards;
  const failed = handoff({ id: "f", status: "failed", result: "It broke", lastProgressAt: NOW - 2 * HOUR });

  it("shows a closed Needs you card in Done with who closed it, when and why", () => {
    const [card] = withClosures([failed], { "handoff:f": closure() });
    expect(card).toMatchObject({ column: "done", state: "closed", updatedAt: NOW - HOUR, closedBy: { kind: "person", name: "Rama" }, closedReason: "Fixed by hand" });
  });

  it("drops the bot's question from a closed card and omits an empty reason", () => {
    const asking = handoff({ id: "q", status: "waiting", question: "Which list?", lastProgressAt: NOW - 2 * HOUR });
    const [card] = withClosures([asking], { "handoff:q": closure({ by: { kind: "bot", botId: "cleo" }, reason: undefined }) });
    expect(card).toMatchObject({ column: "done", state: "closed", closedBy: { kind: "bot", botId: "cleo" } });
    expect(card).not.toHaveProperty("question");
    expect(card).not.toHaveProperty("closedReason");
  });

  it("shows the card in its own column again when it changed after the close", () => {
    const changed = handoff({ id: "f", status: "failed", result: "It broke again", lastProgressAt: NOW - HOUR / 2 });
    const [card] = withClosures([changed], { "handoff:f": closure() });
    expect(card).toMatchObject({ column: "needs-you", state: "failed" });
    expect(card).not.toHaveProperty("closedBy");
  });

  it("leaves a card that is not in Needs you where it is", () => {
    const running = handoff({ id: "r", status: "running", lastProgressAt: NOW - 2 * HOUR });
    expect(withClosures([running], { "handoff:r": closure() })[0]).toMatchObject({ column: "working", state: "running" });
  });

  it("closes a conversation that waits on the person and a failed routine run", () => {
    const cards = boardView({
      handoffs: () => [], runs: () => [run({ id: "x", status: "failed", finishedAt: NOW - 2 * HOUR })],
      threads: [{ botId: "atlas", task: thread({ threadId: "w", activity: "waiting-on-you", updatedAt: NOW - 2 * HOUR }) }],
      closed: () => closure(),
    }, everyone, NOW).cards;
    expect(cards.map((card) => [card.id, card.column, card.state]).sort()).toEqual([["routine:x", "done", "closed"], ["thread:w", "done", "closed"]]);
  });
});

describe("which bot may move a card to Done", () => {
  const card = { botId: "scout", fromBotId: "cleo" };
  const chief = { id: "chief", chiefOfStaff: true, section: "Sales" };

  it("allows the bot that does the work and the bot that handed it over", () => {
    expect(botMayClose(card, { id: "scout" }, undefined, true)).toBe(true);
    expect(botMayClose(card, { id: "cleo" }, undefined, true)).toBe(true);
  });

  it("refuses another bot's card to a bot that is not a Chief of Staff", () => {
    expect(botMayClose(card, { id: "atlas" }, undefined, false)).toBe(false);
    expect(botMayClose({ botId: "scout" }, { id: "atlas", chiefOfStaff: false }, undefined, false)).toBe(false);
  });

  it("lets a Chief of Staff close any card off a Team Cloud", () => {
    expect(botMayClose(card, chief, { section: "Support" }, false)).toBe(true);
  });

  it("limits a Chief of Staff on a Team Cloud to bots in the same non-empty section", () => {
    expect(botMayClose(card, chief, { section: "Sales" }, true)).toBe(true);
    expect(botMayClose(card, chief, { section: "Support" }, true)).toBe(false);
    expect(botMayClose(card, chief, undefined, true)).toBe(false);
    expect(botMayClose(card, { id: "chief", chiefOfStaff: true }, {}, true)).toBe(false);
    expect(botMayClose(card, { id: "chief", chiefOfStaff: true, section: " " }, { section: " " }, true)).toBe(false);
  });
});

describe("todo cards and the viewer", () => {
  const todo = (over: Record<string, unknown>) => ({
    id: "t1", title: "Plan", status: "done", start: { kind: "free" }, rank: 1, madeBy: { kind: "person", name: "R" }, botId: "atlas",
    attempts: 1, depth: 0, createdAt: NOW - HOUR, updatedAt: NOW - HOUR, finishedAt: NOW - HOUR, result: "Reply text", ...over,
  }) as unknown as import("../shared/todo.ts").Todo;
  const view = (todos: import("../shared/todo.ts").Todo[], viewer: BoardViewer) =>
    boardView({ handoffs: () => [], threads: [], runs: () => [], todos: () => ({ todos, picker: null }) }, viewer, NOW).cards;

  it("hides a todo, with its result, when the viewer cannot see the conversation where it ran (security)", () => {
    const viewer: BoardViewer = { thread: (id) => id !== "work-private", bot: () => true, audience: () => true, routine: () => true };
    expect(view([todo({ threadId: "work-private" })], viewer)).toEqual([]);
    expect(view([todo({ threadId: "work-open" })], viewer)).toHaveLength(1);
  });

  it("hides a todo of an audience the viewer is not in, and counts no hidden todo in a place in the queue (security)", () => {
    const viewer: BoardViewer = { thread: () => true, bot: () => true, audience: (audience) => audience === "team", routine: () => true };
    const queued = (id: string, rank: number, audience: string) => todo({ id, title: id, status: "queued", rank, result: undefined, finishedAt: undefined, audience });
    const cards = view([queued("private-1", 1, "member:other"), queued("shared", 2, "team")], viewer);
    expect(cards.map((card) => card.todoId)).toEqual(["shared"]);
    expect(cards[0]).toMatchObject({ state: "queued", place: 1 });
  });
});

describe("a todo that became a routine", () => {
  const repeating = { id: "t1", title: "Plan", status: "queued", start: { kind: "free" }, rank: 1, madeBy: { kind: "person", name: "R" }, botId: "atlas", routineId: "r1",
    attempts: 0, depth: 0, createdAt: NOW - HOUR, updatedAt: NOW - HOUR } as unknown as import("../shared/todo.ts").Todo;
  const ids = (runs: Run[], routineRan?: BoardSources["routineRan"]) =>
    boardView({ handoffs: () => [], threads: [], runs: () => runs, todos: () => ({ todos: [repeating], picker: null }), ...(routineRan ? { routineRan } : {}) }, everyone, NOW).cards.map((card) => card.id);

  it("keeps its To do card until its first run starts", () => {
    expect(ids([])).toEqual(["todo:t1"]);
    expect(ids([run({ id: "q" }), run({ id: "m", status: "missed" }), run({ id: "other", routineId: "r2", startedAt: NOW })])).toEqual(["todo:t1"]);
    expect(ids([run({ id: "r", status: "running", startedAt: NOW })])).toEqual([]);
  });

  it("stays gone when its first run is older than the Board's window", () => {
    expect(ids([], (routineId) => routineId === "r1")).toEqual([]);
    expect(ids([], () => false)).toEqual(["todo:t1"]);
  });
});

describe("Coming up", () => {
  type Routine = ReturnType<NonNullable<BoardSources["routines"]>>[number];
  const routine = (id: string, inMinutes: number, over: Partial<Routine> = {}): Routine => ({
    id, name: `Routine ${id}`, botId: "atlas", enabled: true, schedule: { type: "once", at: NOW + inMinutes * 60_000 },
    nextRunAt: NOW + inMinutes * 60_000, createdAt: NOW - BOARD_DONE_WINDOW_MS, ...over,
  });
  const view = (routines: Routine[], viewer = everyone, runs: Run[] = []) =>
    boardView({ handoffs: () => [], threads: [], runs: () => runs, routines: () => routines }, viewer, NOW);

  it("lists the next three planned runs soonest first and counts the rest within a day", () => {
    const result = view([routine("d", 240), routine("a", 30, { name: "**Morning** brief", groupId: "g1" }), routine("c", 120), routine("b", 60), routine("e", 600), routine("late", BOARD_COMING_UP_MS / 60_000 + 5)]);
    expect(result.comingUp).toEqual([
      { routineId: "a", name: "Morning brief", botId: "atlas", groupId: "g1", at: NOW + 30 * 60_000 },
      { routineId: "b", name: "Routine b", botId: "atlas", at: NOW + HOUR },
      { routineId: "c", name: "Routine c", botId: "atlas", at: NOW + 2 * HOUR },
    ]);
    expect(result.comingUpMore).toBe(2);
  });

  it("leaves out paused routines, routines the viewer may not see, and a time that already has a run", () => {
    const viewer: BoardViewer = { ...everyone, routine: (ref) => ref.botId !== "hidden" };
    const result = view([routine("off", 30, { enabled: false }), routine("secret", 40, { botId: "hidden" }), routine("ran", 50), routine("shown", 60)], viewer,
      [run({ id: "x", routineId: "ran", scheduledFor: NOW + 50 * 60_000 })]);
    expect(result.comingUp?.map((item) => item.routineId)).toEqual(["shown"]);
    expect(result.comingUpMore).toBe(0);
  });

  it("lists the runs that are going, running ones first, and hides what the viewer may not see", () => {
    const viewer: BoardViewer = { ...everyone, routine: (ref) => ref.botId !== "hidden" };
    const result = view([], viewer, [
      run({ id: "q", status: "queued", retryAt: NOW + 5 }), run({ id: "late", status: "running", startedAt: NOW - 10 }),
      run({ id: "mate", status: "waiting", attention: ROUTINE_HANDOFF_WAIT, startedAt: NOW - 20, threadId: "t9", groupId: "g1", routineName: "**Weekly** report" }),
      run({ id: "ask", status: "waiting", attention: "Which list?" }), run({ id: "secret", status: "running", botId: "hidden" }),
      ...(["completed", "failed", "cancelled", "missed"] as const).map((status) => run({ id: status, status, finishedAt: NOW })),
    ]);
    expect(result.runsNow).toEqual([
      { runId: "mate", routineId: "r1", name: "Weekly report", botId: "atlas", groupId: "g1", threadId: "t9", state: "running", at: NOW - 20 },
      { runId: "late", routineId: "r1", name: "Daily digest", botId: "atlas", state: "running", at: NOW - 10 },
      { runId: "q", routineId: "r1", name: "Daily digest", botId: "atlas", state: "queued", at: NOW + 5 },
    ]);
  });

  it("is absent when the server gives no routines", () => {
    const result = boardView({ handoffs: () => [], threads: [], runs: () => [] }, everyone, NOW);
    expect(result).toEqual({ cards: [], runsNow: [] });
  });
});
