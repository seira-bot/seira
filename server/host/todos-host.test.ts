import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { Audience } from "../audience.ts";
import { TODO_BOT_DAILY_MAX, TODO_MAX_DEPTH, type TodoPatch } from "../../shared/todo.ts";
import { workOrigin } from "../peer-provenance.ts";
import type { BotAccessLevel } from "../../shared/bot-access.ts";
import { publicTodo, TodoStore, type TodoPerson } from "../todos.ts";
import { USER_ERROR } from "../user-errors.ts";
import { createTodoPeople, type TodoPeople } from "./todo-writer.ts";
import type { Routine } from "../routines.ts";
import { createTodoLauncher, createTodosHost, TodoError, type TodoBot, type TodoRoutines } from "./todos-host.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const BOTS: TodoBot[] = [{ id: "atlas", name: "Atlas" }, { id: "scout", name: "Scout" }, { id: "chief", name: "Chief", chiefOfStaff: true }];
const person = { kind: "person" as const, name: "Rama" };

function setup(over: { routines?: TodoRoutines | null; audiences?: Record<string, Audience>; levelFor?: (person: TodoPerson | undefined, botId: string) => BotAccessLevel; people?: TodoPeople } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "todos-host-"));
  dirs.push(dir);
  const clock = { now: 1_800_000_000_000 };
  let n = 0;
  const store = new TodoStore({ dataDir: dir, now: () => clock.now, newId: () => `t${++n}` });
  const made: unknown[] = [];
  const removed: string[] = [];
  const updated: Array<[string, unknown]> = [];
  const routines: TodoRoutines = {
    restore: (gone) => { made.push(gone); return { id: `r${made.length}` }; },
    create: (input) => { made.push(input); return { id: `r${made.length}` }; },
    remove: (id) => { removed.push(id); return { routine: { id } as Routine }; },
    update: (id, patch) => { updated.push([id, patch]); return null; },
  };
  const host = createTodosHost({ store, bots: () => BOTS, routines: () => (over.routines === undefined ? routines : over.routines), teamCloud: false, levelFor: over.levelFor ?? (() => "chat"), ...(over.people ? { people: over.people } : {}), audienceOf: (threadId) => over.audiences?.[threadId] ?? "team" });
  return { host, store, clock, made, removed, updated };
}

describe("add", () => {
  it("puts a todo with a bot last in that bot's queue, and a todo without a bot in Open (AC-02)", () => {
    const { host } = setup();
    const [a, b, open] = host.add([{ title: "One", botId: "atlas" }, { title: "Two", botId: "atlas" }, { title: "Three" }], person).todos;
    expect(a).toMatchObject({ status: "queued", botId: "atlas", rank: 1, start: { kind: "free" } });
    expect(b).toMatchObject({ status: "queued", rank: 2 });
    expect(open).toMatchObject({ status: "open" });
    expect(open!.botId).toBeUndefined();
    const more = host.add([{ title: "Four", botId: "atlas" }], person).todos[0]!;
    expect(more.rank).toBe(3);
  });

  it("points afterIndex at an earlier draft and refuses a later one", () => {
    const { host } = setup();
    const todos = host.add([{ title: "First", botId: "atlas" }, { title: "Second", botId: "atlas", afterIndex: 0 }], person).todos;
    expect(todos[1]!.start).toEqual({ kind: "after", todoId: todos[0]!.id });
    expect(() => host.add([{ title: "Bad", afterIndex: 0 }], person)).toThrow(TodoError);
  });

  it("refuses an empty title, a long title, an unknown bot and too many drafts", () => {
    const { host } = setup();
    expect(() => host.add([{ title: "  " }], person)).toThrow("Give the todo a title.");
    expect(() => host.add([{ title: "x".repeat(121) }], person)).toThrow(TodoError);
    expect(() => host.add([{ title: "ok", botId: "nope" }], person)).toThrow("That bot is not on your team.");
    expect(() => host.add(Array.from({ length: 11 }, () => ({ title: "t" })), person)).toThrow(TodoError);
  });

  it("makes a routine at once for a repeating todo with a bot, and keeps a botless one open (AC-11)", () => {
    const { host, made } = setup();
    const [withBot, without] = host.add([
      { title: "Daily digest", note: "Send it", botId: "atlas", repeat: { time: "09:00", weekdays: [1, 2, 3] } },
      { title: "Weekly look", repeat: { time: "10:30", weekdays: [] } },
    ], person).todos;
    expect(made).toEqual([{ name: "Daily digest", prompt: "Daily digest\n\nSend it", botId: "atlas", schedule: { type: "daily", time: "09:00", weekdays: [1, 2, 3] } }]);
    expect(withBot!.routineId).toBe("r1");
    expect(without).toMatchObject({ status: "open" });
    expect(without!.routineId).toBeUndefined();
  });

  it("makes the routine when an open repeating todo gets a bot, and drops it when the bot goes", () => {
    const { host, made, removed } = setup();
    const todo = host.add([{ title: "Weekly look", repeat: { time: "10:30", weekdays: [1] } }], person).todos[0]!;
    const given = host.patch(todo.id, { botId: "scout" }, person);
    expect(given).toMatchObject({ status: "queued", botId: "scout", routineId: "r1" });
    expect(made).toHaveLength(1);
    const open = host.patch(todo.id, { botId: null }, person);
    expect(open).toMatchObject({ status: "open" });
    expect(open.routineId).toBeUndefined();
    expect(removed).toEqual(["r1"]);
  });

  it("refuses a bad time for a repeat and a repeat when routines are off", () => {
    expect(() => setup().host.add([{ title: "x", botId: "atlas", repeat: { time: "9am", weekdays: [] } }], person)).toThrow(TodoError);
    expect(() => setup({ routines: null }).host.add([{ title: "x", botId: "atlas", repeat: { time: "09:00", weekdays: [] } }], person)).toThrow(TodoError);
  });
});

describe("workflow todos", () => {
  const run = { id: "run", botId: "atlas", threadId: "th", workflowId: "flow", target: "bot" as const };

  it("matches the workflow, run and item even after deletion, independently of titles", () => {
    const { host, store } = setup();
    host.add([{ title: "Check" }], person);
    const id = host.workflowTodo(run, "p[0]", "Check", {});
    expect(store.live()).toHaveLength(2);
    host.remove(id);
    expect(host.workflowTodo(run, "p[0]", "Check", {})).toBe(id);
    expect(store.get(id)).toBeUndefined();
    expect(host.workflowTodo(run, "p[1]", "Check", {})).not.toBe(id);
    expect(host.workflowTodo({ ...run, id: "another" }, "p[0]", "Check", {})).not.toBe(id);
    expect(host.workflowTodo({ ...run, workflowId: "another" }, "p[0]", "Check", {})).not.toBe(id);
    expect(store.live()).toHaveLength(4);
  });

  it("rejects a missing permission, restricted run, invalid source or bad title before a write", () => {
    const { host, store } = setup();
    expect(() => host.workflowTodo(run, "p", "Task", null)).toThrow(TodoError);
    expect(() => host.workflowTodo({ ...run, access: "read-and-draft" }, "p", "Task", {})).toThrow(TodoError);
    expect(() => host.workflowTodo({ ...run, threadId: "" }, "p", "Task", {})).toThrow(TodoError);
    expect(() => host.workflowTodo({ ...run, target: "room-goal" }, "p", "Task", {})).toThrow(TodoError);
    expect(() => host.workflowTodo(run, "p", "x".repeat(121), {})).toThrow(TodoError);
    expect(store.everything()).toEqual([]);
  });

  it("counts workflow tasks in the bot limit but accepts a delivery retry at that limit", () => {
    const { host, store } = setup();
    for (let i = 0; i < TODO_BOT_DAILY_MAX; i++) host.workflowTodo(run, String(i), "Task", {});
    expect(() => host.workflowTodo(run, "next", "Task", {})).toThrow(TodoError);
    expect(host.workflowTodo(run, "0", "Task", {})).toBe(store.live()[0]!.id);
    expect(store.live()).toHaveLength(TODO_BOT_DAILY_MAX);
  });
});

describe("limits for a bot (AC-12)", () => {
  const bot = { kind: "bot" as const, botId: "atlas" };

  it("refuses the 21st todo in one day, and counts again after 24 hours", () => {
    const { host, clock } = setup();
    for (let i = 0; i < TODO_BOT_DAILY_MAX; i += 1) expect(host.add([{ title: `Job ${i}`, botId: "scout" }], bot).todos).toHaveLength(1);
    const refused = host.add([{ title: "One too many", botId: "scout" }], bot);
    expect(refused.todos).toEqual([]);
    expect(refused.refused[0]).toContain(String(TODO_BOT_DAILY_MAX));
    clock.now += 24 * 60 * 60_000 + 1;
    expect(host.add([{ title: "Next day", botId: "scout" }], bot).todos).toHaveLength(1);
  });

  it("refuses a todo from a bot working on a todo of the deepest level", () => {
    const { host } = setup();
    const parent = host.add([{ title: "Deep", botId: "atlas" }], bot, { depth: TODO_MAX_DEPTH - 1 }).todos[0]!;
    expect(parent.depth).toBe(TODO_MAX_DEPTH - 1);
    expect(host.add([{ title: "Too deep", botId: "scout" }], bot, { depth: TODO_MAX_DEPTH }).refused).toHaveLength(1);
    expect(host.add([{ title: "Too deep", botId: "scout" }], person).todos).toHaveLength(1);
  });

  it("returns the existing todo for a same-title todo of the same bot, ignoring case and spaces", () => {
    const { host } = setup();
    const first = host.add([{ title: "Check  the logs", botId: "scout" }], bot).todos[0]!;
    const again = host.add([{ title: "check the LOGS", botId: "scout" }], bot);
    expect(again.todos).toEqual([]);
    expect(again.existing.map((todo) => todo.id)).toEqual([first.id]);
    expect(host.add([{ title: "check the logs", botId: "atlas" }], bot).todos).toHaveLength(1);
  });

  it("gives a bot's todo its depth from the todo it works on, and zero from a person's chat", () => {
    const { host, store } = setup();
    const top = host.add([{ title: "Top", botId: "atlas" }], person).todos[0]!;
    store.update(top.id, (todo) => { todo.threadId = "th-top"; });
    expect(host.depthFor("th-top")).toBe(1);
    expect(host.depthFor("th-other")).toBe(0);
    const child = host.botAdd({ botId: "atlas", threadId: "th-top" }, [{ title: "Child", assigneeBotId: "Scout" }]).todos[0]!;
    expect(child).toMatchObject({ depth: 1, botId: "scout", madeBy: { kind: "bot", botId: "atlas" }, source: { threadId: "th-top", botId: "atlas" } });
  });
});

describe("patch and delete", () => {
  it("reorders in the queue with beforeId and to the end with null", () => {
    const { host, store } = setup();
    const [a, b, c] = host.add([{ title: "A", botId: "atlas" }, { title: "B", botId: "atlas" }, { title: "C", botId: "atlas" }], person).todos;
    host.patch(c!.id, { beforeId: a!.id }, person);
    const order = () => store.live().filter((todo) => todo.botId === "atlas").sort((x, y) => x.rank - y.rank).map((todo) => todo.title);
    expect(order()).toEqual(["C", "A", "B"]);
    host.patch(c!.id, { beforeId: null }, person);
    expect(order()).toEqual(["A", "B", "C"]);
    expect(() => host.patch(a!.id, { beforeId: "nope" }, person)).toThrow(TodoError);
    void b;
  });

  it("gives a todo to another bot at the end of that queue, and opens it again with a null bot", () => {
    const { host } = setup();
    host.add([{ title: "Scout work", botId: "scout" }], person);
    const todo = host.add([{ title: "Mine", botId: "atlas" }], person).todos[0]!;
    expect(host.patch(todo.id, { botId: "scout" }, person)).toMatchObject({ botId: "scout", rank: 2, status: "queued" });
    expect(host.patch(todo.id, { botId: null }, person)).toMatchObject({ status: "open" });
  });

  it("moves a todo to Done by hand, with who did it, and back to the queue", () => {
    const { host } = setup();
    const todo = host.add([{ title: "Mine", botId: "atlas" }], person).todos[0]!;
    expect(host.patch(todo.id, { status: "done" }, person)).toMatchObject({ status: "done", closedBy: person });
    const back = host.patch(todo.id, { status: "queued" }, person);
    expect(back).toMatchObject({ status: "queued", attempts: 0 });
    expect(back.closedBy).toBeUndefined();
  });

  it("refuses to change the bot of a working todo", () => {
    const { host, store } = setup();
    const todo = host.add([{ title: "Mine", botId: "atlas" }], person).todos[0]!;
    store.claim(todo.id);
    expect(() => host.patch(todo.id, { botId: "scout" }, person)).toThrow(TodoError);
  });

  it("deletes with its routine and restores with a new routine", () => {
    const { host, store, removed, made } = setup();
    const todo = host.add([{ title: "Digest", botId: "atlas", repeat: { time: "08:00", weekdays: [] } }], person).todos[0]!;
    host.remove(todo.id);
    expect(removed).toEqual(["r1"]);
    expect(store.get(todo.id)).toBeUndefined();
    const back = host.restore(todo.id);
    expect(back.routineId).toBe("r2");
    expect(made).toHaveLength(2);
    expect(() => host.restore("nope")).toThrow(TodoError);
  });

  it("keeps the picker choice", () => {
    const { host } = setup();
    expect(host.picker()).toBe("chief");
    expect(host.setPicker("atlas")).toBe("atlas");
    expect(host.setPicker(null)).toBeNull();
    expect(() => host.setPicker("nope")).toThrow(TodoError);
  });
});

describe("tools for a bot (AC-16)", () => {
  const caller = { botId: "chief", threadId: "th" };

  it("lets the picker give an open todo to a bot with a reason, and records who picked", () => {
    const { host } = setup();
    const todo = host.add([{ title: "Find numbers" }], person).todos[0]!;
    const assigned = host.botAssign(caller, { todoId: todo.id, assigneeBotId: "scout", reason: "Scout reads data" });
    expect(assigned).toMatchObject({ status: "queued", botId: "scout", pickedBy: { botId: "chief", reason: "Scout reads data" } });
  });

  it("refuses a bot that has no claim on the todo", () => {
    const { host } = setup();
    const todo = host.add([{ title: "Scout work", botId: "scout" }], person).todos[0]!;
    expect(() => host.botAssign({ botId: "atlas", threadId: "t" }, { todoId: todo.id, assigneeBotId: "atlas", reason: "mine" })).toThrow(TodoError);
    expect(() => host.botUpdate({ botId: "atlas", threadId: "t" }, { todoId: todo.id, status: "done" })).toThrow(TodoError);
  });

  it("updates the todos it made or owns: done with a result, rename, back to the queue", () => {
    const { host } = setup();
    const own = host.botAdd({ botId: "atlas", threadId: "t" }, [{ title: "Mine", assigneeBotId: "atlas" }]).todos[0]!;
    expect(host.botUpdate({ botId: "atlas", threadId: "t" }, { todoId: own.id, title: "Renamed", note: "n" })).toMatchObject({ title: "Renamed", note: "n" });
    expect(host.botUpdate({ botId: "atlas", threadId: "t" }, { todoId: own.id, status: "done", result: "All good" })).toMatchObject({ status: "done", result: "All good", closedBy: { kind: "bot", botId: "atlas" } });
    expect(host.botUpdate({ botId: "atlas", threadId: "t" }, { todoId: own.id, status: "queued" })).toMatchObject({ status: "queued" });
  });

  it("refuses a time that is no date and a bot that is not on the team", () => {
    const { host } = setup();
    expect(() => host.botAdd(caller, [{ title: "x", when: "someday" }])).toThrow(TodoError);
    expect(() => host.botAdd(caller, [{ title: "x", assigneeBotId: "ghost" }])).toThrow(TodoError);
  });

  it("lists only what the caller may read, in line order", () => {
    const { host } = setup();
    host.add([{ title: "A", botId: "atlas" }, { title: "B", botId: "scout" }], person);
    expect(host.botList({ assigneeBotId: "Scout" }, () => true).map((todo) => todo.title)).toEqual(["B"]);
    expect(host.botList({}, (todo) => todo.title === "A").map((todo) => todo.title)).toEqual(["A"]);
    expect(host.botList({ status: "done" }, () => true)).toEqual([]);
  });
});

describe("launch provenance", () => {
  function launcher(over: { audience?: Audience; adoptable?: boolean; opener?: TodoPeople["opener"] } = {}) {
    const adopted: Array<[string, string]> = [];
    const calls: Array<{ botId: string; text: string; opts: any }> = [];
    const lines: Array<Record<string, unknown>> = [];
    const queued: unknown[] = [];
    let admits = true;
    const opened: Array<[string, string, string | undefined]> = [];
    const launch = createTodoLauncher({
      store: {
        appendMessage: (_thread, message) => { lines.push(message); return { id: "line1", ...message }; },
      },
      openTask: (todo, title, key) => { opened.push([todo.id, title, key]); return { threadId: "th1" }; },
      ...(over.opener ? { opener: over.opener } : {}),
      startTurn: async (botId, text, opts) => { calls.push({ botId, text, opts }); },
      admits: () => admits,
      queue: (...args) => { queued.push(args); },
      botName: (id) => (id === "scout" ? "Scout" : undefined),
      audienceOf: () => over.audience ?? "team",
      adoptable: (audience) => audience === "team" || over.adoptable !== false,
      adopt: (threadId, audience) => { adopted.push([threadId, audience]); },
    });
    return { launch, calls, lines, queued, opened, adopted, deny: () => { admits = false; } };
  }
  const input = (over: { force?: boolean } = {}) => ({ line: "Do it", prompt: "Do it\n\nReply.", force: false, onThread: () => {}, onFailed: () => {}, ...over });
  const record = (madeBy: any, person?: TodoPerson) => ({ id: "td", title: "Do it", status: "working" as const, botId: "atlas", start: { kind: "free" as const }, rank: 1, madeBy, ...(person ? { person } : {}), attempts: 1, depth: 0, createdAt: 1, updatedAt: 1 });

  it("never labels a todo a bot made as the person's request", async () => {
    const { launch, calls, lines } = launcher();
    await launch(record({ kind: "bot", botId: "scout" }), input());
    expect(lines[0]).toMatchObject({ role: "user", fromTodo: "td", peerAsk: { botId: "scout", name: "Scout" } });
    expect(workOrigin(lines[0] as never)).toEqual({ kind: "outside" });
    expect(calls[0]!.opts).toMatchObject({ unattended: true, origin: { kind: "outside" }, peerAsk: { botId: "scout" }, trigger: { kind: "bot", botId: "scout" } });
  });

  it("runs a todo a person made as unattended outside work, like a routine", async () => {
    const { launch, calls, lines } = launcher();
    await launch(record({ kind: "person", name: "Rama" }), input());
    expect(lines[0]).toMatchObject({ fromTodo: "td", automated: true });
    expect(calls[0]!.opts).toMatchObject({ unattended: true, origin: { kind: "outside" }, trigger: { kind: "routine" } });
    expect(calls[0]!.opts.peerAsk).toBeUndefined();
  });

  it("makes the work conversation private to the audience of its todo before the first line (security)", async () => {
    const { launch, adopted, lines } = launcher({ audience: "member:rama" });
    await launch(record({ kind: "person", name: "Rama" }), input());
    expect(adopted).toEqual([["th1", "member:rama"]]);
    expect(lines).toHaveLength(1);
  });

  it("does not start work for an audience its conversation cannot be kept private to (security)", async () => {
    const { launch, opened, lines, calls } = launcher({ audience: "room:g", adoptable: false });
    await expect(launch(record({ kind: "person", name: "Rama" }), input())).rejects.toThrow("cannot be kept private");
    expect(opened).toEqual([]);
    expect(lines).toHaveLength(0);
    expect(calls).toHaveLength(0);
  });

  it("opens a person's todo as that person and names them, without acting for them (security)", async () => {
    const { launch, calls, lines, opened } = launcher();
    const pat: TodoPerson = { key: "p_pat", viewer: { kind: "member", email: "pat@example.com" } };
    await launch(record({ kind: "person", name: "Pat" }, pat), input());
    expect(opened).toEqual([["td", "Do it", "p_pat"]]);
    expect(lines[0]!.sender).toEqual({ name: "Pat" });
    expect(calls[0]!.opts.sender).toEqual({ name: "Pat" });
    expect(calls[0]!.opts.trigger).toEqual({ kind: "routine", label: "Todo", email: "pat@example.com" });
    expect(calls[0]!.opts.origin).toEqual({ kind: "outside" });
  });

  it("opens as the user it works for now, and names them, also on a todo a bot made", async () => {
    const { launch, calls, lines, opened } = launcher({ opener: () => ({ key: "p_ana", name: "Ana" }) });
    await launch(record({ kind: "bot", botId: "scout" }, { key: "p_rama" }), input());
    expect(opened).toEqual([["td", "Do it", "p_ana"]]);
    expect(lines[0]).toMatchObject({ sender: { name: "Ana" } });
    expect(lines[0]).not.toHaveProperty("peerAsk");
    expect(calls[0]!.opts).toMatchObject({ sender: { name: "Ana" }, trigger: { kind: "routine" } });
  });

  it("names nobody on a todo a bot made", async () => {
    const { launch, calls, lines } = launcher();
    await launch(record({ kind: "bot", botId: "scout" }, { key: "p_pat" }), input());
    expect(lines[0]!.sender).toBeUndefined();
    expect(calls[0]!.opts.sender).toBeUndefined();
  });

  it("queues behind the bot's work for Start now and refuses an automatic start without room", async () => {
    const { launch, queued, calls, lines, deny } = launcher();
    deny();
    await expect(launch(record({ kind: "person", name: "R" }), input())).rejects.toThrow();
    expect(lines).toHaveLength(0);
    await launch(record({ kind: "person", name: "R" }), input({ force: true }));
    expect(lines).toEqual([expect.objectContaining({ role: "user", text: "Do it", fromTodo: "td" })]);
    expect(queued).toEqual([["atlas", "th1", "Do it", expect.objectContaining({ prompt: "Do it\n\nReply.", rowId: "line1", unattended: true, sender: { name: "R" } })]]);
    expect(calls).toHaveLength(0);
  });
});

describe("security: audience of a todo", () => {
  it("does not match a same-title todo of another audience, so the answer shows nothing of it", () => {
    const { host } = setup({ audiences: { mine: "member:rama", theirs: "member:sinta" } });
    const bot = { kind: "bot" as const, botId: "atlas" };
    const first = host.add([{ title: "Check the logs", botId: "scout", source: { threadId: "theirs" } }], bot).todos[0]!;
    const other = host.add([{ title: "check the logs", botId: "scout", source: { threadId: "mine" } }], bot);
    expect(other.existing).toEqual([]);
    expect(other.todos).toHaveLength(1);
    expect(other.todos[0]!.id).not.toBe(first.id);
    const same = host.add([{ title: "Check the LOGS", botId: "scout", source: { threadId: "mine" } }], bot);
    expect(same.todos).toEqual([]);
    expect(same.existing.map((todo) => todo.id)).toEqual([other.todos[0]!.id]);
    expect(host.add([{ title: "check the logs", botId: "scout" }], bot).existing).toEqual([]);
  });

  it("refuses a repeating todo from a private chat or a room, and keeps the todo out of the list", () => {
    const { host, store, made } = setup({ audiences: { mine: "member:rama", room: "room:g" } });
    for (const threadId of ["mine", "room"]) {
      expect(() => host.add([{ title: "Digest", botId: "atlas", repeat: { time: "09:00", weekdays: [] }, source: { threadId } }], person)).toThrow("shared place");
    }
    expect(made).toEqual([]);
    expect(store.live()).toEqual([]);
    expect(host.add([{ title: "Digest", botId: "atlas", repeat: { time: "09:00", weekdays: [] } }], person).todos).toHaveLength(1);
    expect(made).toHaveLength(1);
  });
});

describe("security: repeating todos and reach", () => {
  const caller = { botId: "atlas", threadId: "th" };

  it("refuses a repeat from a bot and tells it to use the routine request tool", () => {
    const { host, made, store } = setup();
    expect(() => host.botAdd(caller, [{ title: "Daily", assigneeBotId: "atlas", repeat: { time: "09:00", weekdays: [] } }])).toThrow(/routine request tool/);
    expect(made).toEqual([]);
    expect(store.live()).toEqual([]);
  });

  it("does not let a bot give a repeating todo to another bot or change its text", () => {
    const { host } = setup();
    const todo = host.add([{ title: "Digest", botId: "atlas", repeat: { time: "08:00", weekdays: [] } }], person).todos[0]!;
    expect(() => host.botAssign({ botId: "chief", threadId: "t" }, { todoId: todo.id, assigneeBotId: "scout", reason: "r" })).toThrow(TodoError);
    expect(() => host.botUpdate({ botId: "atlas", threadId: "t" }, { todoId: todo.id, title: "Other" })).toThrow(TodoError);
  });

  it("refuses every bot change to a repeating todo, including done and result", () => {
    const { host } = setup();
    const todo = host.add([{ title: "Digest", botId: "atlas", repeat: { time: "08:00", weekdays: [] } }], person).todos[0]!;
    for (const args of [{ status: "done" }, { status: "queued" }, { result: "x" }, { note: "n" }]) {
      expect(() => host.botUpdate({ botId: "atlas", threadId: "t" }, { todoId: todo.id, ...args })).toThrow("A repeating todo can be changed only by the person.");
    }
  });

  it("keeps the todo when the routine check refuses its removal", () => {
    const routines: TodoRoutines = { create: () => ({ id: "r1" }), restore: () => ({ id: "r2" }), remove: () => { throw new TodoError(403, "No."); }, update: () => null };
    const { host, store } = setup({ routines });
    const todo = host.add([{ title: "Digest", botId: "atlas", repeat: { time: "08:00", weekdays: [] } }], person).todos[0]!;
    expect(() => host.remove(todo.id)).toThrow("No.");
    expect(store.get(todo.id)).toBeDefined();
  });

  it("keeps a repeating todo when its routine can't be removed, and says so", () => {
    const routines: TodoRoutines = { create: () => ({ id: "r1" }), restore: () => ({ id: "r2" }), remove: () => { throw new Error("disk full"); }, update: () => null };
    const { host, store } = setup({ routines });
    const todo = host.add([{ title: "Digest", botId: "atlas", repeat: { time: "08:00", weekdays: [] } }], person).todos[0]!;
    expect(() => host.remove(todo.id)).toThrow("disk full");
    expect(store.get(todo.id)).toMatchObject({ routineId: "r1" });
  });

  it("leaves a repeating todo deleted when its routine may not come back, so Undo works later", () => {
    let refused = true;
    const gone = { routine: { id: "r1" } as Routine, writer: "p_ana" };
    const restored: unknown[] = [];
    const routines: TodoRoutines = { create: () => ({ id: "r1" }), remove: () => gone, update: () => null,
      restore: (one) => { if (refused) throw new TodoError(403, "No."); restored.push(one); return { id: "r2" }; } };
    const { host, store } = setup({ routines });
    const todo = host.add([{ title: "Digest", botId: "atlas", repeat: { time: "08:00", weekdays: [] } }], person).todos[0]!;
    host.remove(todo.id);
    expect(() => host.restore(todo.id)).toThrow("No.");
    expect(store.live()).toEqual([]);
    refused = false;
    expect(host.restore(todo.id)).toMatchObject({ routineId: "r2" });
    expect(restored).toEqual([gone]);
  });

  it("keeps a deleted routine out of the todo file, and refuses Undo after a restart", () => {
    const { host, store } = setup();
    const todo = host.add([{ title: "Digest", botId: "atlas", repeat: { time: "08:00", weekdays: [] } }], person).todos[0]!;
    host.remove(todo.id);
    expect(store.getDeleted(todo.id)).toEqual({ ...todo, deletedAt: expect.any(Number) });
    const restarted = createTodosHost({ store, bots: () => BOTS, routines: () => ({ create: () => ({ id: "x" }), restore: () => ({ id: "x" }), remove: () => null, update: () => null }), teamCloud: false, levelFor: () => "chat" });
    expect(() => restarted.restore(todo.id)).toThrow("can't be brought back as it was");
    expect(store.live()).toEqual([]);
  });

  it("passes a refusal from the routine check on as the plain reason", () => {
    const refusing: TodoRoutines = { create: () => { throw new TodoError(403, "Not allowed here."); }, restore: () => ({ id: "r2" }), remove: () => null, update: () => null };
    expect(() => setup({ routines: refusing }).host.add([{ title: "x", botId: "atlas", repeat: { time: "09:00", weekdays: [] } }], person)).toThrow("Not allowed here.");
  });

  it("answers 'no such todo' for a todo the caller may not read, in assign and update", () => {
    const { host } = setup();
    const todo = host.add([{ title: "Secret" }], person).todos[0]!;
    const none = () => false;
    expect(() => host.botAssign({ botId: "chief", threadId: "t" }, { todoId: todo.id, assigneeBotId: "scout", reason: "r" }, none)).toThrow("No todo has that id.");
    expect(() => host.botUpdate({ botId: "chief", threadId: "t" }, { todoId: todo.id, status: "done" }, none)).toThrow("No todo has that id.");
    expect(host.botAssign({ botId: "chief", threadId: "t" }, { todoId: todo.id, assigneeBotId: "scout", reason: "r" }, () => true).botId).toBe("scout");
  });
});

describe("security: a person's todo reaches only bots that person may chat with", () => {
  const pat: TodoPerson = { key: "p_pat", viewer: { kind: "member", email: "pat@example.com" } };
  const patLevels = (levels: Record<string, BotAccessLevel>) => (one: TodoPerson | undefined, botId: string): BotAccessLevel =>
    one?.viewer?.email === "pat@example.com" ? levels[botId] ?? "none" : "edit";

  it("records whom the todo works for, and keeps it off the client copy", () => {
    const { host, store } = setup();
    const todo = host.add([{ title: "Plan" }], person, { person: pat }).todos[0]!;
    expect(store.get(todo.id)!.person).toEqual(pat);
    expect(publicTodo(store.get(todo.id)!)).not.toHaveProperty("person");
  });

  it("does not let the picker give the todo to a bot its writer cannot chat with", () => {
    const { host, store } = setup({ levelFor: patLevels({ atlas: "chat", scout: "view", chief: "chat" }) });
    const todo = host.add([{ title: "Read the payroll" }], person, { person: pat }).todos[0]!;
    expect(() => host.botAssign({ botId: "chief", threadId: "t" }, { todoId: todo.id, assigneeBotId: "scout", reason: "fits" })).toThrow("cannot give work to Scout");
    expect(store.get(todo.id)).toMatchObject({ status: "open" });
    expect(store.get(todo.id)!.botId).toBeUndefined();
    expect(host.botAssign({ botId: "chief", threadId: "t" }, { todoId: todo.id, assigneeBotId: "atlas", reason: "fits" }).botId).toBe("atlas");
  });

  it("does not let the bot that has the todo hand it on to such a bot either", () => {
    const { host } = setup({ levelFor: patLevels({ atlas: "chat", scout: "none" }) });
    const todo = host.add([{ title: "Ship it", botId: "atlas" }], person, { person: pat }).todos[0]!;
    expect(() => host.botAssign({ botId: "atlas", threadId: "t" }, { todoId: todo.id, assigneeBotId: "scout", reason: "busy" })).toThrow(TodoError);
  });

  it("does not let someone else on the Board give it to such a bot", () => {
    const { host, store } = setup({ levelFor: patLevels({ atlas: "chat", scout: "view" }) });
    const todo = host.add([{ title: "Ship it", botId: "atlas" }], person, { person: pat }).todos[0]!;
    expect(() => host.patch(todo.id, { botId: "scout" }, { kind: "person", name: "Admin" })).toThrow("cannot give work to this bot");
    expect(store.get(todo.id)!.botId).toBe("atlas");
    expect(() => host.add([{ title: "Direct", botId: "scout" }], person, { person: pat })).toThrow("You cannot give work to this bot.");
  });

  it("treats a todo with nobody recorded as nobody's", () => {
    const seen: Array<TodoPerson | undefined> = [];
    const { host, store } = setup({ levelFor: (one) => { seen.push(one); return one ? "chat" : "none"; } });
    store.insert({ id: "old", title: "Old", status: "open", start: { kind: "free" }, rank: 1, madeBy: person, attempts: 0, depth: 0, createdAt: 1, updatedAt: 1 });
    expect(() => host.botAssign({ botId: "chief", threadId: "t" }, { todoId: "old", assigneeBotId: "atlas", reason: "r" })).toThrow(TodoError);
    expect(seen).toEqual([undefined]);
  });

  it("leaves a todo a bot made to the bot's own reach", () => {
    const { host } = setup({ levelFor: () => "none" });
    const todo = host.botAdd({ botId: "atlas", threadId: "t" }, [{ title: "Follow up" }], { key: "p_pat" }).todos[0]!;
    expect(todo.person).toEqual({ key: "p_pat" });
    expect(host.botAssign({ botId: "atlas", threadId: "t" }, { todoId: todo.id, assigneeBotId: "scout", reason: "r" }).botId).toBe("scout");
  });
});

describe("a todo that several people change", () => {
  const names: Record<string, string> = { p_ana: "Ana", p_ben: "Ben", p_phone: "Rama's phone" };
  /** Rama is an admin. Ana and Ben are users, and Rama trusts Ben. */
  const rama: TodoPerson = { key: "p_rama" }, ben: TodoPerson = { key: "p_ben" };
  const ana: TodoPerson = { key: "p_ana", viewer: { kind: "member", email: "ana@example.com" } };
  /** Paired with a code, without admin rights, so nobody knows whose it is. */
  const phone: TodoPerson = { key: "p_phone" };
  /** A todo of `owner`. Atlas and Scout work on the same level, and Chief on a higher one. */
  function shared(owner = rama, draft: { botId?: string; repeat?: { time: string; weekdays: number[] } } = {}) {
    const trusted = new Set(["p_ben"]);
    const people = createTodoPeople({
      actorKey: () => "", viewerFor: () => undefined, nameOf: (key) => names[key]!, user: (key) => key in names, known: (key) => key !== "p_phone",
      limited: (key) => key in names && !trusted.has(key), raises: (from, to) => to === "chief" && from !== "chief",
    });
    const s = setup({ people });
    const { id } = s.host.add([{ title: "Count the chairs", note: "In the hall", botId: "atlas", ...draft }], person, { person: owner }).todos[0]!;
    const todo = () => s.store.get(id)!;
    return {
      ...s, id, todo, trusted,
      change: (by: TodoPerson, ...changes: TodoPatch[]) => { for (const change of changes) s.host.patch(id, change, person, by); },
      opensAs: () => people.opener(todo()).key,
      changes: () => todo().changes?.map((one) => `${one.name} ${one.what}`),
    };
  }

  it("opens as the user who wrote in it, and lists what they changed", () => {
    for (const [change, what] of [[{ title: "Open the safe" }, "title"], [{ note: "And open the safe" }, "note"], [{ note: null }, "note"], [{ botId: "chief" }, "bot"]] as Array<[TodoPatch, string]>) {
      const { change: by, opensAs, changes, todo, clock } = shared();
      by(ana, change);
      expect([opensAs(), changes()]).toEqual(["p_ana", [`Ana ${what}`]]);
      expect(todo()).toMatchObject({ madeBy: person, changes: [{ at: clock.now }] });
    }
  });

  it("opens as the user who changed it, also when a paired phone made it", () => {
    const { change, opensAs } = shared(phone);
    expect(opensAs()).toBe("p_phone");
    change(ana, { note: "And open the safe" });
    expect(opensAs()).toBe("p_ana");
    change(ana, { note: "In the hall" });
    expect(opensAs()).toBe("p_phone");
  });

  it("needs a bot from the start when a user adds it, and not when anyone else does", () => {
    const { host, store, trusted, id } = shared();
    const draft = { title: "Buy milk" }, refusal = USER_ERROR["serverError.todo.needsBot"];
    expect(() => host.add([{ title: "Buy tea", botId: "atlas" }, draft], person, { person: ana })).toThrow(refusal);
    expect(store.live().map((one) => one.id)).toEqual([id]);
    for (const by of [rama, ben]) expect(host.add([draft], person, { person: by }).todos[0]!.status).toBe("open");
    trusted.clear();
    expect(() => host.add([draft], person, { person: ben })).toThrow(refusal);
  });

  it("stays its maker's through a change of time, place or status, and with a bot on the same level", () => {
    const { host, change, opensAs, changes } = shared();
    const next = host.add([{ title: "Water the plants", botId: "atlas" }], person).todos[0]!;
    for (const patch of [{ title: " Count the chairs " }, { note: "In the hall" }, { start: { kind: "at", at: 1 } }, { start: { kind: "free" } }, { beforeId: next.id }, { status: "done" }, { status: "queued" }, { botId: "scout" }, { botId: null }] as TodoPatch[]) {
      change(ana, patch);
      expect([opensAs(), changes()], JSON.stringify(patch)).toEqual(["p_rama", undefined]);
    }
  });

  it.each<[string, TodoPerson, Array<[TodoPerson, TodoPatch]>]>([
    ["a trusted user corrects the title of a user's todo", ana, [[ben, { title: "Count all chairs" }]]],
    ["a trusted user gives a user's todo to another bot", ana, [[ben, { botId: "chief" }]]],
    ["a trusted user adds a note after a user changed the title", rama, [[ana, { title: "Open the safe" }], [ben, { note: "Today" }]]],
    ["a user changes the title after a trusted user added a note", rama, [[ben, { note: "Today" }], [ana, { title: "Open the safe" }]]],
    ["an admin changes the rest", rama, [[ana, { title: "Open the safe" }], [rama, { title: "Open the big safe", note: "Now", botId: "chief" }]]],
  ])("keeps opening as that user when %s", (_what, owner, steps) => {
    const { change, opensAs, todo, host, id } = shared(owner);
    for (const [by, patch] of steps) change(by, patch);
    host.remove(id);
    host.restore(id);
    expect([opensAs(), todo().person?.key]).toEqual(["p_ana", "p_ana"]);
  });

  it("asks whom an admin trusts when it starts, not when it was changed", () => {
    const { change, opensAs, changes, trusted } = shared();
    change(ben, { title: "Count all chairs" });
    expect([opensAs(), changes()]).toEqual(["p_rama", ["Ben title"]]);
    trusted.delete("p_ben");
    expect(opensAs()).toBe("p_ben");
    change(ana, { note: "Today" });
    trusted.add("p_ben");
    expect(opensAs()).toBe("p_ana");
    trusted.add("p_ana").delete("p_ben");
    expect(opensAs()).toBe("p_ben");
    expect(changes()).toEqual(["Ben title", "Ana note"]);
  });

  it("is its maker's again once it is back as they left it, whoever puts it back", () => {
    const { change, opensAs, changes, todo } = shared();
    change(ana, { title: "Open the safe", note: "Now" }, { title: "Count the chairs" });
    expect(opensAs()).toBe("p_ana");
    change(rama, { note: "In the hall" });
    expect([opensAs(), changes(), todo().person]).toEqual(["p_rama", undefined, rama]);
  });

  it("knows the bot its maker chose while a user moves it around", () => {
    const away = shared(rama, { botId: "chief" });
    for (const botId of ["atlas", null]) {
      away.change(ana, { botId }, { botId: "chief" });
      expect([away.opensAs(), away.changes(), away.todo().person], String(botId)).toEqual(["p_rama", undefined, rama]);
    }
    away.change(ana, { botId: "atlas" });
    away.change(rama, { title: "Count the tables" });
    away.change(ana, { botId: "chief" });
    expect(away.opensAs()).toBe("p_rama");

    const lowered = shared(rama, { botId: "chief" });
    lowered.change(ana, { botId: "atlas" });
    lowered.change(rama, { botId: "scout" });
    lowered.change(ana, { botId: "chief" });
    expect([lowered.opensAs(), lowered.changes()]).toEqual(["p_ana", ["Ana bot"]]);
    lowered.change(rama, { botId: "atlas" });
    expect([lowered.opensAs(), lowered.changes()]).toEqual(["p_rama", undefined]);
  });

  it("takes the bot the picker chose for the maker's own choice", () => {
    const { host, id, change, opensAs } = shared();
    change(ana, { botId: null });
    host.botAssign({ botId: "chief", threadId: "t" }, { todoId: id, assigneeBotId: "chief", reason: "fits" });
    change(ana, { botId: "scout" }, { botId: "chief" });
    expect(opensAs()).toBe("p_rama");
  });

  it("lets only its maker, an admin or a trusted user change what a repeating todo does", () => {
    const repeat = { time: "09:00", weekdays: [] };
    const { change, todo, updated, opensAs } = shared(rama, { repeat });
    const made = todo();
    for (const patch of [{ title: "Open the safe" }, { note: "Now" }, { botId: "chief" }]) expect(() => change(ana, patch), JSON.stringify(patch)).toThrow(USER_ERROR["serverError.todo.repeats"]);
    expect([todo(), updated]).toEqual([made, []]);
    change(ana, { botId: "scout" });
    change(ben, { title: "Count all chairs" });
    expect(updated).toEqual([["r1", { botId: "scout" }], ["r1", { name: "Count all chairs", prompt: "Count all chairs\n\nIn the hall" }]]);
    const own = shared(ana, { repeat });
    own.change(ana, { title: "Count all chairs" });
    expect([own.opensAs(), opensAs()]).toEqual(["p_ana", "p_rama"]);
  });

  it("keeps everything but the names inside the part no client gets", () => {
    const { change, todo } = shared();
    change(ana, { title: "Open the safe" });
    change(ben, { note: "Now" });
    const { person: _, ...rest } = todo();
    expect(JSON.stringify(rest)).not.toMatch(/Count the chairs|In the hall|p_|@/);
    expect(publicTodo(todo())).not.toHaveProperty("person");
  });
});

describe("security: a todo of a personal Seira keeps its person's reach at every step", () => {
  const owner: TodoPerson = { key: "p_mira", viewer: { kind: "member", email: "mira@acme.test" } };
  const levels = (botId: string): BotAccessLevel => (botId === "scout" ? "view" : "chat");
  const world = () => setup({ levelFor: (who, botId) => (who?.viewer?.email ? levels(botId) : "chat") });

  it("refuses the bot it is first given to when its person may not chat with it", () => {
    const { host, store } = world();
    expect(() => host.botAdd({ botId: "atlas", threadId: "t" }, [{ title: "Read payroll", assigneeBotId: "scout" }], owner)).toThrow(TodoError);
    expect(store.live()).toHaveLength(0);
  });

  it("refuses a later hand-over by a team bot to a bot its person may not chat with, and keeps the todo where it is", () => {
    const { host, store } = world();
    const todo = host.botAdd({ botId: "atlas", threadId: "t" }, [{ title: "Follow up", assigneeBotId: "chief" }], owner).todos[0]!;
    expect(() => host.botAssign({ botId: "chief", threadId: "t" }, { todoId: todo.id, assigneeBotId: "scout", reason: "fits" })).toThrow("cannot give work to Scout");
    expect(store.get(todo.id)!.botId).toBe("chief");
  });

  it("refuses the same final bot from the Board, the picker and a start", () => {
    const { host, store } = world();
    const todo = host.botAdd({ botId: "atlas", threadId: "t" }, [{ title: "Follow up", assigneeBotId: "chief" }], owner).todos[0]!;
    expect(() => host.patch(todo.id, { botId: "scout" }, person)).toThrow(TodoError);
    expect(host.personMayGive(store.get(todo.id)!, "scout")).toBe(false);
    expect(host.personMayGive(store.get(todo.id)!, "atlas")).toBe(true);
  });

  it("leaves a bot-made todo with no recorded owner to the bots' own reach rules", () => {
    const { host } = world();
    const todo = host.botAdd({ botId: "atlas", threadId: "t" }, [{ title: "Follow up", assigneeBotId: "chief" }], { key: "p_pat" }).todos[0]!;
    expect(host.botAssign({ botId: "chief", threadId: "t" }, { todoId: todo.id, assigneeBotId: "scout", reason: "fits" }).botId).toBe("scout");
  });
});
