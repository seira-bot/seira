// Todos on a real self-hosted server that an admin and a user sign in to.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { Todo } from "../shared/todo.ts";
import { SessionRegistry } from "./sessions.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { freePortBlock } from "./testing/ports.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = join(SERVER_DIR, "testing", "fake-claude-cli.ts");
const BOSS = "boss@example.test", ADA = "ada@example.test";

let base: string;
let child: ChildProcess;
let home: string;
let log = "";
const tokens: Record<string, string> = {};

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
async function addTodo(draft: { title: string; botId?: string; repeat?: { time: string; weekdays: number[] } }, as: string | null): Promise<Todo> {
  const added = await api("POST", "/api/todos", { todos: [draft] }, as);
  expect(added.status, JSON.stringify(added.body)).toBe(200);
  return added.body.todos[0];
}

describe.skipIf(process.platform === "win32")("todos on a server with users", () => {
  beforeAll(async () => {
    chmodSync(FAKE_CLAUDE, 0o755);
    home = mkdtempSync(join(tmpdir(), "seira-self-hosted-todos-"));
    const data = join(home, ".seira");
    mkdirSync(data);
    writeFileSync(join(data, "config.json"), JSON.stringify({
      features: { smartSetupChoices: false },
      signIn: { admins: [BOSS], members: [ADA] },
      instances: { claude: { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_VERSION: "2.1.284" }, config: { cli: FAKE_CLAUDE } } },
    }));
    const scopes = (email: string): ("admin" | "client")[] => (email === BOSS ? ["admin", "client"] : ["client"]);
    const registry = new SessionRegistry({ file: join(data, "sessions.json"), emailScopes: scopes });
    for (const email of [BOSS, ADA]) tokens[email] = registry.issue({ label: email, email, scopes: scopes(email) }).token;
    registry.close();
    const port = await freePortBlock([0, 1]);
    base = `http://127.0.0.1:${port}`;
    child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
      cwd: join(SERVER_DIR, ".."), stdio: ["ignore", "pipe", "pipe"],
      env: { ...(process.env.PATH ? { PATH: process.env.PATH } : {}), HOME: home, USERPROFILE: home, SEIRA_PORT: String(port), SEIRA_WEBHOOK_PORT: String(port + 1) },
    });
    for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk) => (log += chunk));
    const deadline = Date.now() + hostTimeout(30_000);
    while (!await fetch(`${base}/api/health`).then((res) => res.ok, () => false)) {
      if (Date.now() > deadline) throw new Error(`the server never came up:\n${log.slice(-4_000)}`);
      await pause(150);
    }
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
});
