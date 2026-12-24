import type { IncomingMessage, ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { VisibleSet } from "../bot-visibility.ts";
import type { BoardSources } from "../board.ts";
import type { BoardClosure, BoardClosures } from "../board-closed.ts";
import { requiredScope, type RequestAuth } from "../request-auth.ts";
import { createTodosHost, TodoError } from "../host/todos-host.ts";
import { TodoStore, type TodoRecord } from "../todos.ts";
import { createBoardRoutes, waitingCardsFor, type BoardRouteDeps } from "./board.ts";
import { createTodoActions } from "./todos.ts";
import { PASS, type RouteContext } from "./table.ts";

const NOW = 1_800_000_000_000;

function setup(hidden: { threads?: string[]; bots?: string[] } = {}, options: { level?: string; more?: ReturnType<BoardSources["handoffs"]>; todos?: unknown[]; todoRefusal?: (todoId: string) => string | null; todoReadable?: (todoId: string) => boolean; closeTodo?: (todoId: string) => void; memberRefusal?: string; todoActions?: Parameters<typeof createBoardRoutes>[0]["todoActions"]; board?: Partial<BoardSources>; decideBlocked?: BoardRouteDeps["decideBlocked"] } = {}) {
  const closed = new Map<string, BoardClosure>();
  const closures: BoardClosures = {
    get: (id) => closed.get(id),
    close: (id, by, reason) => { closed.set(id, { at: NOW, by, ...(reason ? { reason } : {}) }); },
  };
  const sources: BoardSources = {
    handoffs: () => [
      { id: "h1", rootId: "root", parentId: "root", threadId: "t-open", botId: "scout", text: "Find the numbers", createdAt: NOW - 1000, status: "running", result: "", mode: "work" },
      { id: "h2", rootId: "root", parentId: "root", threadId: "t-secret", botId: "scout", text: "Private work", createdAt: NOW - 1000, status: "running", result: "", mode: "work" },
      ...(options.more ?? []),
    ],
    threads: [{ botId: "atlas", task: { threadId: "t-chat", title: "Chat", createdAt: NOW - 5000, activity: "working", tracked: true } }],
    runs: () => [
      { id: "r1", routineId: "rt", routineName: "Digest", botId: "atlas", status: "queued", scheduledFor: NOW - 10 },
      { id: "r2", routineId: "rt", routineName: "Secret digest", botId: "ghost", status: "queued", scheduledFor: NOW - 10 },
      { id: "r3", routineId: "rt", routineName: "Digest", botId: "atlas", status: "running", threadId: "t-secret", scheduledFor: NOW - 10 },
    ],
    ...(options.todos ? { todos: () => ({ todos: options.todos as never, picker: null }) } : {}),
    routines: () => [
      { id: "rt-open", name: "Morning brief", botId: "atlas", enabled: true, schedule: { type: "once", at: NOW + 60_000 }, nextRunAt: NOW + 60_000, createdAt: NOW - 10 },
      { id: "rt-ghost", name: "Ghost brief", botId: "ghost", enabled: true, schedule: { type: "once", at: NOW + 60_000 }, nextRunAt: NOW + 60_000, createdAt: NOW - 10 },
    ],
  };
  Object.assign(sources, options.board);
  const visible = {
    everything: false,
    thread: (id: string) => !(hidden.threads ?? []).includes(id),
    hides: (id: string) => (hidden.threads ?? []).includes(id),
    routineShown: () => true,
    bot: (id: string) => !(hidden.bots ?? []).includes(id),
    group: () => true,
    shows: () => true,
    level: (id: string) => ((hidden.bots ?? []).includes(id) ? "none" : options.level ?? "chat"),
  } as unknown as VisibleSet;
  const deps: BoardRouteDeps = { sources: () => sources, visibleFor: () => visible, closures, closerName: () => "Rama", now: () => NOW,
    todoActions: options.todoActions ?? { start: async () => { throw new Error("not here"); }, change: () => { throw new Error("not here"); } },
    ...(options.decideBlocked ? { decideBlocked: options.decideBlocked } : {}),
    ...(options.closeTodo ? { closeTodo: (todoId: string) => options.closeTodo!(todoId) } : {}),
    ...(options.todoRefusal ? { todoRefusal: (_auth: RequestAuth, todoId: string) => options.todoRefusal!(todoId) } : {}),
    ...(options.todoReadable ? { todoReadable: (_auth: RequestAuth, todoId: string) => options.todoReadable!(todoId) } : {}),
    ...(options.memberRefusal ? { memberRefusal: () => options.memberRefusal! } : {}) };
  const route = createBoardRoutes(deps);
  const call = async (method: string, target: string, body: unknown = {}) => {
    const url = new URL(target, "http://127.0.0.1"), path = url.pathname;
    const sent: { status?: number; body?: any } = {};
    const out = await route({
      req: {} as IncomingMessage, res: {} as ServerResponse, url, path, method,
      auth: { kind: "loopback", scopes: ["client"] } as RequestAuth, readBody: (async () => body) as RouteContext["readBody"],
      json: ((_res: ServerResponse, status: number, body: unknown) => { sent.status = status; sent.body = body; }) as RouteContext["json"],
    });
    return { out, ...sent };
  };
  return { call, closed, sources, deps };
}

describe("GET /api/board", () => {
  it("answers with the cards, and a paired client may read it", async () => {
    const { call } = setup();
    const { status, body } = await call("GET", "/api/board");
    expect(status).toBe(200);
    expect(body.cards.map((c: { id: string }) => c.id).sort()).toEqual(["handoff:h1", "handoff:h2", "thread:t-chat"]);
    expect(body.runsNow.map((run: { runId: string }) => run.runId)).toEqual(["r3", "r1", "r2"]);
    expect(requiredScope("GET", "/api/board")).toBe("client");
  });

  it("shows a member of a shared desktop an empty Board and refuses them a close (security)", async () => {
    const { call, closed } = setup({}, { memberRefusal: "Ask the owner.", todos: [{ id: "td1", title: "Owner's plan", botId: "atlas", status: "queued", createdAt: NOW - 10, updatedAt: NOW - 10 }] });
    const { status, body } = await call("GET", "/api/board");
    expect(status).toBe(200);
    expect(body.cards).toEqual([]);
    expect(body.comingUp).toEqual([]);
    expect(body.runsNow).toEqual([]);
    expect(await call("POST", "/api/board/close", { cardId: "thread:t-chat" })).toMatchObject({ status: 403, body: { error: "Ask the owner." } });
    expect(closed.size).toBe(0);
    expect((await call("GET", "/api/boards")).out).toBe(PASS);
  });

  it("gives a member of a shared desktop none of the owner's waiting work (security)", () => {
    const auth = { kind: "loopback", scopes: ["client"] } as RequestAuth;
    const todos = [{ id: "td1", title: "Owner's plan", botId: "atlas", status: "needs-you", stuck: "stopped", madeBy: { kind: "person", name: "Rama" }, createdAt: NOW - 10, updatedAt: NOW - 10 }];
    expect(waitingCardsFor(setup({}, { todos }).deps, auth).map((card) => card.id)).toEqual(["todo:td1"]);
    expect(waitingCardsFor(setup({}, { todos, memberRefusal: "Ask the owner." }).deps, auth)).toEqual([]);
  });

  it("lists Coming up only from routines the viewer may see", async () => {
    const { body } = await setup({ bots: ["ghost"] }).call("GET", "/api/board");
    expect(body.comingUp).toEqual([{ routineId: "rt-open", name: "Morning brief", botId: "atlas", at: NOW + 60_000 }]);
    expect(body.comingUpMore).toBe(0);
  });

  it("adds the parent card of a goal only for an app that asks, and moves its part, not the goal", async () => {
    const failed = { id: "h3", rootId: "root", parentId: "root", threadId: "t-three", botId: "scout", text: "Send it", createdAt: NOW - 1000, status: "failed" as const, result: "No access", mode: "work" as const };
    const { call, closed } = setup({ threads: ["t-secret"] }, { more: [failed] });
    for (const plain of ["/api/board", "/api/board?goals=0"]) {
      const { cards } = (await call("GET", plain)).body;
      expect(cards.map((one: { id: string }) => one.id).sort()).toEqual(["handoff:h1", "handoff:h3", "thread:t-chat"]);
      expect(JSON.stringify(cards)).not.toContain("parentCardId");
    }
    const { cards } = (await call("GET", "/api/board?goals=1")).body;
    expect(cards.filter((one: { parentCardId?: string }) => !one.parentCardId).map((one: { id: string }) => one.id).sort()).toEqual(["goal:root", "thread:t-chat"]);
    expect(cards.find((one: { id: string }) => one.id === "goal:root")).toMatchObject({ column: "needs-you", statusLine: "No access", children: { done: 0, total: 2 } });
    expect(await call("POST", "/api/board/close", { cardId: "goal:root" })).toMatchObject({ status: 404 });
    expect(await call("POST", "/api/board/move", { cardId: "handoff:h3", column: "done" })).toMatchObject({ status: 200 });
    expect([...closed.keys()]).toEqual(["handoff:h3"]);
    expect((await call("GET", "/api/board?goals=1")).body.cards.find((one: { id: string }) => one.id === "goal:root")).toMatchObject({ column: "working", children: { done: 1, total: 2 } });
  });

  it("refuses other methods and leaves other paths alone", async () => {
    const { call } = setup();
    expect(await call("PUT", "/api/board")).toMatchObject({ status: 405, body: { error: "method not allowed" } });
    expect(await call("POST", "/api/board")).toMatchObject({ status: 405, body: { error: "method not allowed" } });
    expect(await call("GET", "/api/board/close")).toMatchObject({ status: 405 });
    expect((await call("GET", "/api/boards")).out).toBe(PASS);
  });

  it("leaves out conversations and routine runs the viewer may not see", async () => {
    const { call } = setup({ threads: ["t-secret", "t-chat"], bots: ["ghost"] });
    const { body } = await call("GET", "/api/board");
    expect(body.cards.map((c: { id: string }) => c.id).sort()).toEqual(["handoff:h1"]);
    expect(body.runsNow.map((run: { runId: string }) => run.runId)).toEqual(["r1"]);
  });
});

describe("POST /api/board/close", () => {
  const failed = { id: "h3", rootId: "root", parentId: "root", threadId: "t-failed", botId: "scout", text: "Send the report", createdAt: NOW - 5000, status: "failed" as const, result: "It broke", mode: "work" as const };
  const close = (call: ReturnType<typeof setup>["call"], cardId: string, reason?: string) => call("POST", "/api/board/close", { cardId, ...(reason ? { reason } : {}) });

  it("moves a Needs you card to Done with the person's name and reason, and a client may call it", async () => {
    const { call } = setup({}, { more: [failed] });
    expect(await close(call, "handoff:h3", "Fixed by hand")).toMatchObject({ status: 200, body: { ok: true } });
    const { body } = await call("GET", "/api/board");
    expect(body.cards.find((c: { id: string }) => c.id === "handoff:h3")).toMatchObject({
      column: "done", state: "closed", updatedAt: NOW, closedBy: { kind: "person", name: "Rama" }, closedReason: "Fixed by hand",
    });
    expect(requiredScope("POST", "/api/board/close")).toBe("client");
  });

  it("hides a failed workflow card and refuses to close it if a step used a private chat", async () => {
    const { call, closed, sources } = setup({ threads: ["t-secret"] });
    const run = {
      id: "run", routineId: "hook", routineName: "Orders", botId: "atlas", status: "failed" as const,
      scheduledFor: NOW - 10, threadId: "t-open", workflowId: "flow", workflowBotIds: ["atlas"],
      triggerSource: "webhook", workflowRoomId: null, error: "Private failure details",
    };
    sources.runs = () => [{ ...run, stepThreads: { "t-secret": {} } }];
    const { body } = await call("GET", "/api/board");
    expect(body.cards).not.toContainEqual(expect.objectContaining({ id: "routine:run" }));
    expect(JSON.stringify(body)).not.toContain(run.error);
    expect(await close(call, "routine:run")).toMatchObject({ status: 404 });
    expect(closed.size).toBe(0);

    sources.runs = () => [{ ...run, stepThreads: { "t-open": {} } }];
    expect((await call("GET", "/api/board")).body.cards).toContainEqual(expect.objectContaining({ id: "routine:run", error: run.error }));
    expect(await close(call, "routine:run")).toMatchObject({ status: 200 });
  });

  it("refuses a card the person cannot see, and a card that does not exist, and keeps the card", async () => {
    const { call, closed } = setup({ threads: ["t-failed"] }, { more: [failed] });
    expect(await close(call, "handoff:h3")).toMatchObject({ status: 404 });
    expect(await close(call, "handoff:nope")).toMatchObject({ status: 404 });
    expect(closed.size).toBe(0);
  });

  it("refuses a person who may only view the card's bot, and keeps the card", async () => {
    const { call, closed } = setup({}, { level: "view", more: [failed] });
    expect(await close(call, "handoff:h3")).toMatchObject({ status: 403 });
    expect(closed.size).toBe(0);
    const { body } = await call("GET", "/api/board");
    expect(body.cards.find((c: { id: string }) => c.id === "handoff:h3")).toMatchObject({ column: "needs-you" });
  });

  it("refuses a card that is not in Needs you, and a card that is already in Done", async () => {
    const { call, closed } = setup({}, { more: [failed] });
    expect(await close(call, "handoff:h1")).toMatchObject({ status: 409 });
    expect(await close(call, "handoff:h3")).toMatchObject({ status: 200 });
    expect(await close(call, "handoff:h3")).toMatchObject({ status: 409 });
    expect([...closed.keys()]).toEqual(["handoff:h3"]);
  });

  it("refuses to close a todo card that the person may not change, and leaves the todo alone", async () => {
    const todo = { id: "t1", title: "Plan", status: "needs-you", start: { kind: "free" }, rank: 1, madeBy: { kind: "person", name: "R" }, botId: "atlas", attempts: 1, depth: 0, createdAt: NOW - 1000, updatedAt: NOW - 1000 };
    const closedTodos: string[] = [];
    const { call } = setup({}, { todos: [todo], todoRefusal: () => "a todo someone else wrote", closeTodo: (id) => { closedTodos.push(id); } });
    expect(await close(call, "todo:t1")).toMatchObject({ status: 403, body: { error: "a todo someone else wrote" } });
    expect(closedTodos).toEqual([]);
    const open = setup({}, { todos: [todo], todoRefusal: () => null, closeTodo: (id) => { closedTodos.push(id); } });
    expect(await close(open.call, "todo:t1")).toMatchObject({ status: 200 });
    expect(closedTodos).toEqual(["t1"]);
  });

  it("leaves out a todo card the person may not read, and answers its close with 404 (security)", async () => {
    const card = (id: string) => ({ id, title: `Plan ${id}`, status: "needs-you", start: { kind: "free" }, rank: 1, madeBy: { kind: "person", name: "R" }, botId: "atlas", attempts: 1, depth: 0, createdAt: NOW - 1000, updatedAt: NOW - 1000 });
    const closedTodos: string[] = [];
    const { call } = setup({}, { todos: [card("mine"), card("theirs")], todoReadable: (id) => id === "mine", todoRefusal: () => null, closeTodo: (id) => { closedTodos.push(id); } });
    const ids = ((await call("GET", "/api/board")).body.cards as Array<{ id: string }>).map((one) => one.id);
    expect(ids).toContain("todo:mine");
    expect(ids).not.toContain("todo:theirs");
    expect(await close(call, "todo:theirs")).toMatchObject({ status: 404 });
    expect(closedTodos).toEqual([]);
    expect(await close(call, "todo:mine")).toMatchObject({ status: 200 });
    expect(closedTodos).toEqual(["mine"]);
  });

  it("refuses a body without a card id or with a reason that is too long", async () => {
    const { call, closed } = setup({}, { more: [failed] });
    expect(await call("POST", "/api/board/close", {})).toMatchObject({ status: 400 });
    expect(await close(call, "handoff:h3", "x".repeat(201))).toMatchObject({ status: 400 });
    expect(closed.size).toBe(0);
  });
});

describe("POST /api/board/move", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

  /** The Board over a real todo store, so that a move is the change that the todo routes make. */
  function withTodos(options: { changeRefusal?: string; unreadable?: string[]; level?: string; startRefusal?: string } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "board-move-"));
    dirs.push(dir);
    let n = 0;
    const store = new TodoStore({ dataDir: dir, newId: () => `t${++n}`, now: () => NOW });
    const bots = [{ id: "atlas", name: "Atlas" }];
    const host = createTodosHost({ store, bots: () => bots, routines: () => null, teamCloud: false, levelFor: () => "chat", audienceOf: () => "team" });
    const started: string[] = [];
    const visible = { thread: () => true, bot: () => true, group: () => true, shows: () => true, level: () => options.level ?? "chat" } as unknown as VisibleSet;
    const readable = (todo: TodoRecord) => !(options.unreadable ?? []).includes(todo.id);
    const todoActions = createTodoActions({
      store, host, visibleFor: () => visible, threadOwner: () => undefined, personName: () => "Rama", withPerson: (_auth, work) => work(),
      runner: { wake: () => {}, startNow: async (id) => {
        if (options.startRefusal) throw new TodoError(409, options.startRefusal);
        started.push(id);
        return store.get(id)!;
      } },
      routineRefusal: () => null, changeRefusal: () => options.changeRefusal ?? null,
      todoPerson: () => ({ key: "p", viewer: { kind: "member", email: "ada@example.test" } }), readable: (_auth, todo) => readable(todo),
    });
    const { call, closed } = setup({}, {
      todoActions, ...(options.level ? { level: options.level } : {}), closeTodo: (id) => { host.markDone(id, { kind: "person", name: "Rama" }); },
      todoReadable: (id) => readable(store.get(id)!), board: { todos: () => ({ todos: store.live(), picker: "atlas" }) },
      more: [{ id: "failed", rootId: "root", parentId: "root", threadId: "t-failed", botId: "scout", text: "Fetch", createdAt: NOW - 500, status: "failed", result: "No access", mode: "work" }],
    });
    const add = (title: string, botId?: string) => host.add([{ title, ...(botId ? { botId } : {}) }], { kind: "person", name: "Rama" }).todos[0]!.id;
    const columnOf = async (cardId: string) => (await call("GET", "/api/board")).body.cards.find((card: { id: string }) => card.id === cardId)?.column;
    const move = (cardId: string, column: string, more: object = {}) => call("POST", "/api/board/move", { cardId, column, ...more });
    return { add, call, closed, columnOf, host, move, started, store };
  }

  it("moves a Needs you card to Done, as the close does, and a client may call it", async () => {
    const w = withTodos();
    expect(await w.move("handoff:failed", "done", { reason: "Handled" })).toMatchObject({ status: 200, body: { ok: true } });
    expect(w.closed.get("handoff:failed")).toEqual({ at: NOW, by: { kind: "person", name: "Rama" }, reason: "Handled" });
    expect(await w.columnOf("handoff:failed")).toBe("done");
    const todo = w.add("Stuck", "atlas");
    w.store.update(todo, (one) => { one.status = "needs-you"; });
    expect((await w.move(`todo:${todo}`, "done")).status).toBe(200);
    expect(w.store.get(todo)!.status).toBe("done");
    expect(requiredScope("POST", "/api/board/move")).toBe("client");
    expect((await w.call("GET", "/api/board/move")).status).toBe(405);
  });

  it("starts a todo in To do, and puts a finished one back in the queue of its bot", async () => {
    const w = withTodos();
    const todo = w.add("Write the plan", "atlas");
    expect((await w.move(`todo:${todo}`, "working")).status).toBe(200);
    expect(w.started).toEqual([todo]);
    w.host.markDone(todo, { kind: "person", name: "Rama" }, "Written");
    expect(await w.columnOf(`todo:${todo}`)).toBe("done");
    expect((await w.move(`todo:${todo}`, "todo")).status).toBe(200);
    expect(w.store.get(todo)).toMatchObject({ status: "queued", botId: "atlas", attempts: 0 });
    expect(await w.columnOf(`todo:${todo}`)).toBe("todo");
  });

  it("refuses every other move with 409 and changes nothing", async () => {
    const w = withTodos();
    const queued = w.add("Queued", "atlas"), open = w.add("Open"), working = w.add("Working", "atlas"), waiting = w.add("Waiting", "atlas"), done = w.add("Done", "atlas");
    w.store.update(working, (one) => { one.status = "working"; });
    w.store.update(waiting, (one) => { one.status = "needs-you"; });
    w.host.markDone(done, { kind: "person", name: "Rama" });
    const before = JSON.stringify(w.store.live());
    const legal = new Set([`todo:${queued} working`, `todo:${waiting} done`, `todo:${done} todo`, "handoff:failed done"]);
    const cards = [...[queued, open, working, waiting, done].map((id) => `todo:${id}`), "handoff:failed", "handoff:h1", "thread:t-chat"];
    for (const card of cards) for (const column of ["todo", "working", "needs-you", "done"]) {
      if (legal.has(`${card} ${column}`)) continue;
      expect((await w.move(card, column)).status, `${card} ${column}`).toBe(409);
    }
    expect(JSON.stringify(w.store.live())).toBe(before);
    expect(w.started).toEqual([]);
    expect(w.closed.size).toBe(0);
  });

  it("answers a card that the person may not read as a missing one (security)", async () => {
    const w = withTodos({ unreadable: ["t1"] });
    const todo = w.add("Private", "atlas");
    for (const card of [`todo:${todo}`, "todo:none"]) expect(await w.move(card, "working")).toMatchObject({ status: 404, body: { error: "no such card" } });
    expect(w.started).toEqual([]);
  });

  it("keeps the rules of the todo routes on who may change a todo (security)", async () => {
    for (const [options, error] of [[{ level: "view" }, /You cannot/u], [{ changeRefusal: "Only its writer can." }, /Only its writer can\./u]] as const) {
      const w = withTodos(options);
      const queued = w.add("Queued", "atlas"), done = w.add("Done", "atlas");
      w.host.markDone(done, { kind: "person", name: "Rama" });
      for (const [card, column] of [[queued, "working"], [done, "todo"]]) {
        const refused = await w.move(`todo:${card}`, column!);
        expect(refused.status).toBe(403);
        expect(refused.body.error).toMatch(error);
      }
      expect(w.started).toEqual([]);
      expect(w.store.get(done)!.status).toBe("done");
    }
  });

  it("leaves a repeating todo to its set time", async () => {
    const w = withTodos();
    const waiting = w.add("Digest", "atlas"), done = w.add("Digest of today", "atlas");
    w.store.update(waiting, (one) => { one.routineId = "r1"; });
    w.store.update(done, (one) => { one.status = "done"; one.finishedAt = NOW; one.routineId = "r1"; });
    for (const [id, column] of [[waiting, "working"], [done, "todo"]]) {
      expect(await w.move(`todo:${id}`, column!)).toMatchObject({ status: 409, body: { error: "a repeating todo starts at its set time" } });
    }
    expect(w.started).toEqual([]);
    expect(w.store.get(done)!.status).toBe("done");
  });

  it("passes on why a todo cannot start, and refuses a wrong body and a member of a shared desktop", async () => {
    const w = withTodos({ startRefusal: "This todo already started." });
    const todo = w.add("Plan", "atlas");
    expect(await w.move(`todo:${todo}`, "working")).toMatchObject({ status: 409, body: { error: "This todo already started." } });
    expect((await w.move(`todo:${todo}`, "elsewhere")).status).toBe(400);
    expect((await w.move(`todo:${todo}`, "working", { reason: "Now" })).status).toBe(400);
    const member = setup({}, { memberRefusal: "Ask the owner." });
    expect(await member.call("POST", "/api/board/move", { cardId: "thread:t-chat", column: "done" })).toMatchObject({ status: 403, body: { error: "Ask the owner." } });
  });
});

describe("a hand-off whose earlier one was not done", () => {
  const more = [{ id: "h4", rootId: "root", parentId: "root", threadId: "t-four", botId: "scout", text: "Send it", createdAt: NOW - 1000, status: "waiting" as const, question: "Start it?", waitsFor: ["h1"], result: "", mode: "work" as const },
    { id: "h5", rootId: "root", parentId: "root", threadId: "t-five", botId: "scout", text: "Ask it", createdAt: NOW - 1000, status: "waiting" as const, question: "Which list?", result: "", mode: "work" as const }];
  const board = (level = "chat", refuse = false) => {
    const decided: string[] = [];
    const made = setup({}, { more, level, decideBlocked: async (_auth, id, action) => { decided.push(`${action} ${id}`); return refuse ? { ok: false, status: 404, error: "The chat is gone." } : { ok: true }; } });
    return { ...made, decided };
  };

  it("starts with a move to Working and closes with a move to Done", async () => {
    const w = board();
    expect(await w.call("POST", "/api/board/move", { cardId: "handoff:h4", column: "working" })).toMatchObject({ status: 200 });
    expect(await w.call("POST", "/api/board/move", { cardId: "handoff:h4", column: "done" })).toMatchObject({ status: 200 });
    expect(await w.call("POST", "/api/board/close", { cardId: "handoff:h4" })).toMatchObject({ status: 200 });
    expect(w.decided).toEqual(["start h4", "close h4", "close h4"]);
    expect(w.closed.size).toBe(0);
  });

  it("does neither for who may only look, passes on a refusal, and starts no other waiting hand-off (security)", async () => {
    const viewer = board("view");
    for (const column of ["working", "done"]) expect((await viewer.call("POST", "/api/board/move", { cardId: "handoff:h4", column })).status).toBe(403);
    expect(viewer.decided).toEqual([]);
    expect(await board("chat", true).call("POST", "/api/board/move", { cardId: "handoff:h4", column: "working" })).toMatchObject({ status: 404, body: { error: "The chat is gone." } });
    expect((await board().call("POST", "/api/board/move", { cardId: "handoff:h5", column: "working" })).status).toBe(409);
  });
});
