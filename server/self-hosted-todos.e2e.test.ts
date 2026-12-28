// Todos on a real self-hosted server that an admin and users sign in to. The admin trusts one of the users.
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Todo, TodoDraft } from "../shared/todo.ts";
import { SessionRegistry } from "./sessions.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const BOSS = "boss@example.test", ADA = "ada@example.test", BEN = "ben@example.test", PHONE = "a paired phone";
const CAPABILITY_KEY = "self-hosted-todos-capability";

let base: string;
let child: ChildProcess;
let home: string;
let log = "";
const tokens: Record<string, string> = {};
const inHome = (...path: string[]) => join(home, ...path);

async function start() {
  const port = await freePortBlock([0, 1]);
  base = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: join(SERVER_DIR, ".."), stdio: ["ignore", "pipe", "pipe"],
    env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, SEIRA_PORT: String(port), SEIRA_WEBHOOK_PORT: String(port + 1), SEIRA_TEST_INTERNAL_CAPABILITY_KEY: CAPABILITY_KEY },
  });
  for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk) => (log += chunk));
  const deadline = Date.now() + hostTimeout(30_000);
  while (!await fetch(`${base}/api/health`).then((res) => res.ok, () => false)) {
    if (Date.now() > deadline) throw new Error(`the server never came up:\n${log.slice(-4_000)}`);
    await pause(150);
  }
}

/** As someone who signed in, or as the owner at this computer (null). */
const api = async (method: string, path: string, body?: unknown, as: string | null = null): Promise<{ status: number; body: any }> => {
  const res = await fetch(base + path, {
    method, headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...(as ? { authorization: `Bearer ${tokens[as]}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

async function makeBot(name: string): Promise<string> {
  const made = await api("POST", "/api/bots", { name });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body.bot.id;
}
async function addTodo(draft: TodoDraft, as: string | null): Promise<Todo> {
  const added = await api("POST", "/api/todos", { todos: [draft] }, as);
  expect(added.status, JSON.stringify(added.body)).toBe(200);
  return added.body.todos[0];
}

/** What this bot's tools for todos, the Board, search, conversations and automations answer it in this conversation, in that
 * order. */
async function toolsShow(botId: string, threadId: string): Promise<string[]> {
  const minted = await fetch(`${base}/api/testing/internal-capability`, { method: "POST", headers: { "content-type": "application/json", "x-seira-test-capability": CAPABILITY_KEY }, body: JSON.stringify({ botId, threadId }) });
  const { token } = await minted.json() as { token: string }, from = { fromBotId: botId, fromThreadId: threadId };
  return Promise.all([["todos", {}], ["board-close", {}], ["session-search", { q: "Count", scope: "conversations" }], ["threads", {}], ["triggers", {}]].map(async ([tool, query]) => {
    const res = await fetch(`${base}/api/internal/${tool}?${new URLSearchParams({ ...from, ...(query as object) })}`, { headers: { authorization: `Bearer ${token}` } });
    expect(res.status, String(tool)).toBe(200);
    return res.text();
  }));
}

const until = <T>(read: () => Promise<T> | T) => expect.poll(read, { timeout: hostTimeout(30_000) });
const todoOf = async (id: string, as: string | null = null) => ((await api("GET", "/api/todos", undefined, as)).body.todos as Todo[]).find((one) => one.id === id);
/** Everything the AI was given for each turn in which a bot hands out todos. */
const handedOut = () => readdirSync(inHome("dumps")).filter((name) => name.endsWith(".json"))
  .map((name) => readFileSync(inHome("dumps", name), "utf8")).filter((text) => text.includes("Some todos have no bot yet"));
/** The words of Ada's todos. */
const ADAS = /Count the (?:forks|plates|lamps|stairs)/;
/** The conversations where this bot handed out todos, newest first. */
const pickerChats = async (botId: string) => ((await api("GET", "/api/bots")).body.bots as Array<{ id: string; busy?: boolean; tasks: Array<{ threadId: string; title: string }> }>)
  .find((one) => one.id === botId)!.tasks.filter((task) => task.title === "Todos to hand out").map((task) => task.threadId);

describe.skipIf(process.platform === "win32")("todos on a server with users", () => {
  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "seira-self-hosted-todos-"));
    for (const folder of [".seira", "dumps"]) mkdirSync(inHome(folder));
    writeFileSync(inHome(".seira", "config.json"), JSON.stringify({
      features: { smartSetupChoices: false },
      signIn: { admins: [BOSS], members: [ADA, BEN], trusted: [BEN] },
      instances: { claude: { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_DUMP_DIR: inHome("dumps") }, config: { cli: FAKE_CLAUDE } } },
    }));
    const scopes = (email: string): ("admin" | "client")[] => (email === BOSS ? ["admin", "client"] : ["client"]);
    const registry = new SessionRegistry({ file: inHome(".seira", "sessions.json"), emailScopes: scopes });
    for (const email of [BOSS, ADA, BEN]) tokens[email] = registry.issue({ label: email, email, scopes: scopes(email) }).token;
    tokens[PHONE] = registry.issue({ label: PHONE, scopes: ["client"] }).token;
    registry.close();
    await start();
  }, hostTimeout(60_000));
  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it.each([["the owner at this computer", null], ["an admin", BOSS], ["a user", ADA]])("deletes a repeating todo with its routine and brings both back, for %s", async (who, as) => {
    const title = `Daily count for ${who}`, botId = await makeBot(`Desk of ${who}`), repeat = { time: "03:00", weekdays: [1, 3] };
    const routines = async () => ((await api("GET", "/api/routines")).body.routines as Array<{ id: string; name: string; schedule: unknown }>).filter((one) => one.name === title).map(({ id, schedule }) => ({ id, schedule }));
    const todo = await addTodo({ title, botId, repeat }, as), schedule = expect.objectContaining({ type: "daily", ...repeat });
    expect(await routines()).toEqual([{ id: todo.routineId, schedule }]);

    expect(await api("DELETE", `/api/todos/${todo.id}`, undefined, as)).toEqual({ status: 200, body: { ok: true } });
    expect(await routines()).toEqual([]);
    expect((await api("GET", "/api/todos", undefined, as)).body.todos.filter((one: Todo) => one.id === todo.id)).toEqual([]);

    const back = await api("POST", `/api/todos/${todo.id}/restore`, {}, as);
    expect(back).toMatchObject({ status: 200, body: { todo: { id: todo.id, title, botId, repeat } } });
    expect(await routines()).toEqual([{ id: back.body.todo.routineId, schedule }]);
    // It starts at its time, not by hand, and what came back can be changed and deleted again.
    expect((await api("POST", `/api/todos/${todo.id}/start`, {}, as)).status).toBe(409);
    expect((await api("PATCH", `/api/todos/${todo.id}`, { note: "Twice" }, as)).status).toBe(200);
    expect((await api("DELETE", `/api/todos/${todo.id}`, undefined, as)).status).toBe(200);
    expect(await routines()).toEqual([]);
  }, hostTimeout(60_000));

  it("asks a user for the bot of their todo, and never gives the bot that hands out todos a user's words", async () => {
    const picker = await makeBot("Picker"), helper = await makeBot("Helper");
    expect((await api("PUT", "/api/todos/picker", { botId: picker })).status).toBe(200);
    const choosesBot = async (as: string | null) => (await api("GET", "/api/todos", undefined, as)).body.choosesBot;
    expect(await Promise.all([ADA, PHONE, BEN, BOSS, null].map(choosesBot))).toEqual(["you", "you", "users", "users", "users"]);
    for (const user of [ADA, PHONE]) expect(await api("POST", "/api/todos", { todos: [{ title: "Count the forks" }] }, user)).toMatchObject({ status: 400, body: { errorKey: "serverError.todo.needsBot", errorCode: "SEI-CHAT-139" } });

    // The admin's and the trusted user's go to the bot that hands them out. It fits them to no bot here.
    const theirs = [await addTodo({ title: "Count the spoons" }, BEN), await addTodo({ title: "Count the knives" }, BOSS)];
    for (const { id, title } of theirs) {
      await until(() => handedOut().some((text) => text.includes(title))).toBe(true);
      await until(async () => (await todoOf(id))?.stuck).toBe("unassigned");
    }
    // Without its bot, a user's todo waits for a person.
    const adas = await addTodo({ title: "Count the plates", botId: helper, start: { kind: "at", at: Date.now() + 86_400_000 } }, ADA);
    expect((await api("PATCH", `/api/todos/${adas.id}`, { botId: null }, ADA)).status).toBe(200);
    const waits = async () => { const one = await todoOf(adas.id, ADA); return [one?.status, one?.stuck]; };
    await until(waits).toEqual(["needs-you", "unread"]);

    // As an older version left it: Ada's todo is open, another one waits for her answer in a conversation of the bot that
    // hands out todos, and that bot goes on in the conversation it always had.
    const threadId = (await api("POST", `/api/bots/${picker}/tasks`, { title: "Count the stairs" }, ADA)).body.task.threadId;
    const [older] = await pickerChats(picker), file = inHome(".seira", "todos.json");
    await waitForExit(child, { signal: "SIGTERM" });
    const { todos, meta: { picks: _unknown, ...meta }, ...rest } = JSON.parse(readFileSync(file, "utf8"));
    const open = todos.map((one: Todo) => (one.id === adas.id ? { ...one, status: "open", stuck: undefined } : one)), hers = open.find((one: Todo) => one.id === adas.id);
    const asks = { ...hers, id: "asks", title: "Count the stairs", status: "needs-you", question: "Which stairs?", botId: picker, threadId };
    writeFileSync(file, JSON.stringify({ ...rest, meta: { ...meta, pickerThreads: { [picker]: older } }, todos: [...open, asks] }));
    await start();
    const next = await addTodo({ title: "Count the cups" }, BOSS);
    await until(() => handedOut().some((text) => text.includes(next.title))).toBe(true);
    await until(waits).toEqual(["needs-you", "unread"]);
    await until(async () => (await todoOf(next.id))?.stuck).toBe("unassigned");
    const chats = await pickerChats(picker), chat = chats.find((threadId) => threadId !== older)!;
    expect(chats).toHaveLength(2);

    // Ada's todos for this bot itself name a conversation and a routine of its own, but it hears of neither there. In the
    // owner's own chat with it, its tools show all of them.
    const lamps = await addTodo({ title: "Count the lamps", botId: picker }, ADA);
    await addTodo({ title: "Count the stairs", botId: picker, repeat: { time: "03:00", weekdays: [] } }, ADA);
    await until(async () => (await todoOf(lamps.id))?.status).toBe("done");
    const bottles = await addTodo({ title: "Count the bottles" }, BOSS);
    await until(() => handedOut().some((text) => text.includes(bottles.title))).toBe(true);
    await until(async () => (await todoOf(bottles.id))?.stuck).toBe("unassigned");
    expect(handedOut().filter((text) => ADAS.test(text))).toEqual([]);
    const own = (await api("POST", `/api/bots/${picker}/tasks`, { title: "My chat" })).body.task.threadId as string;
    const [handingOut, asked] = [await toolsShow(picker, chat), await toolsShow(picker, own)];
    expect(handingOut.map((answer) => ADAS.test(answer))).toEqual([false, false, false, false, false]);
    expect(asked.map((answer) => ADAS.test(answer))).toEqual([true, true, true, true, true]);
    expect(handingOut[0]).toContain(bottles.title);

    // Ada changes the boss's open todo and puts it back: it waits for a person only in between.
    expect((await api("PUT", "/api/todos/picker", { botId: null })).status).toBe(200);
    const corks = await addTodo({ title: "Count the corks" }, BOSS), stuck = async () => (await todoOf(corks.id))?.stuck;
    const rename = async (title: string) => expect((await api("PATCH", `/api/todos/${corks.id}`, { title }, ADA)).status).toBe(200);
    await rename("Count the forks");
    expect((await api("PUT", "/api/todos/picker", { botId: picker })).status).toBe(200);
    await until(stuck).toBe("unread");
    await rename(corks.title);
    await until(stuck).toBe("unassigned");
    expect([corks.title, "Count the forks"].map((title) => handedOut().some((text) => text.includes(title)))).toEqual([true, false]);

    // Once a user writes in that conversation, the bot goes on in a new one.
    expect((await api("POST", `/api/bots/${picker}/messages`, { threadId: chat, text: "Hello", sendId: randomUUID() }, ADA)).status).toBe(202);
    await addTodo({ title: "Count the bowls" }, BOSS);
    await until(async () => (await pickerChats(picker)).length).toBe(3);

    expect((await api("PATCH", `/api/todos/${adas.id}`, { botId: helper, start: { kind: "free" } }, ADA)).body.todo).toMatchObject({ status: "queued", botId: helper });
    await until(async () => (await todoOf(adas.id))?.status).toBe("done");
  }, hostTimeout(120_000));
});
