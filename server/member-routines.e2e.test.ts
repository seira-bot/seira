import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlSeira, verificationServerArgs, verificationServerEnvironment } from "../scripts/control-seira.ts";
import { personKey } from "./person-key.ts";
import { serverLine } from "./server-lines.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CAPABILITY_KEY = "member-routines-fixture-capability";
const GUEST = personKey({ id: "", email: "guest@example.test" });

it("lets only the owner's turn set up and change routines and triggers on a shared desktop", async () => {
  const owner = randomBytes(32).toString("base64url");
  const realFetch = globalThis.fetch;
  globalThis.fetch = (input, init = {}) => realFetch(input, { ...init,
    headers: { ...Object.fromEntries(new Headers(init.headers)), "x-seira-desktop-owner": owner } });
  const parentEnv = { ...process.env, SEIRA_TEST_DESKTOP_OWNER_TOKEN: owner, SEIRA_TEST_INTERNAL_CAPABILITY_KEY: CAPABILITY_KEY, FAKE_CLAUDE_VERSION: "2.1.284" };
  const fixture = await launchVerificationServer(parentEnv);
  const { url, dataDir } = fixture.info;
  let server: ChildProcess = fixture.child;
  let restarted = false;
  try {
    const api = async (method: string, path: string, body?: unknown) => {
      const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const result = await response.json() as any;
      expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
      return result;
    };
    const control = (...args: string[]) => runControlSeira([...args, "--url", url]) as Promise<any>;
    const bot = (await control("new-bot", "--name", "Scout")).bot as { id: string; activeTaskId: string };
    const ownerThread = bot.activeTaskId;
    const { task: guestTask } = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Guest chat" });

    await waitForExit(server, { signal: "SIGTERM" });
    const configPath = join(dataDir, "config.json");
    writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, "utf8")), shareComputer: { enabled: true } }, null, 2));
    writeFileSync(join(dataDir, "thread-starters.json"), JSON.stringify({ [guestTask.threadId]: GUEST }), { mode: 0o600 });
    const env = verificationServerEnvironment(parentEnv, dataDir, Number(new URL(url).port));
    const log = openSync(fixture.info.logPath, "a", 0o600);
    server = spawn(process.execPath, verificationServerArgs(env), { cwd: ROOT, env, stdio: ["ignore", log, log] });
    restarted = true;
    closeSync(log);
    await expect.poll(async () => {
      try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: hostTimeout(30_000) }).toBe(true);

    const capability = async (threadId: string) => {
      const minted = await fetch(`${url}/api/testing/internal-capability`, { method: "POST",
        headers: { "content-type": "application/json", "x-seira-test-capability": CAPABILITY_KEY }, body: JSON.stringify({ botId: bot.id, threadId }) });
      return (await minted.json() as { token: string }).token;
    };
    const request = async (threadId: string, body: object) => {
      const response = await fetch(`${url}/api/internal/trigger-requests?fromBotId=${bot.id}`, { method: "POST",
        headers: { authorization: `Bearer ${await capability(threadId)}`, "content-type": "application/json" },
        body: JSON.stringify({ fromBotId: bot.id, fromThreadId: threadId, ...body }) });
      return { status: response.status, body: await response.json().catch(() => null) as any };
    };
    const routineNamed = async (name: string) => ((await api("GET", "/api/routines")).routines as any[]).find((routine) => routine.name === name);
    const schedule = (name: string, instructions: string) => ({ action: "create", kind: "schedule", routine: { name, instructions, schedule: { type: "interval", everyMinutes: 60 } } });

    const made = await request(ownerThread, schedule("Owner routine", "owner-instructions"));
    expect(made.body?.state, JSON.stringify(made.body)).toBe("applied");
    const id = made.body.result.resultId as string;

    const refusal = serverLine(undefined, "server.sharedDesktop.automationRefusal");
    const refused = [
      schedule("Member routine", "member-instructions"),
      { action: "update", triggerId: id, changes: { instructions: "member-rewrite" } },
      { action: "pause", triggerId: id },
      { action: "resume", triggerId: id },
      { action: "run_now", triggerId: id },
      { action: "delete", triggerId: id },
      { action: "create", kind: "webhook", webhook: { name: "Member hook", instructions: "member-hook" } },
      { action: "create", kind: "app", trigger: { name: "Member app", instructions: "member-app" } },
    ];
    for (const body of refused) {
      const result = await request(guestTask.threadId, body);
      expect(result, JSON.stringify(body)).toMatchObject({ status: 403, body: { error: refusal } });
    }
    expect(await routineNamed("Member routine")).toBeUndefined();
    expect(await routineNamed("Owner routine")).toMatchObject({ id, prompt: expect.stringContaining("owner-instructions"), enabled: true });

    const changed = await request(ownerThread, { action: "update", triggerId: id, changes: { instructions: "owner-rewrite" } });
    expect(changed.status, JSON.stringify(changed.body)).toBe(201);
    expect(await routineNamed("Owner routine")).toMatchObject({ prompt: expect.stringContaining("owner-rewrite") });

    // Run-level changes need a run the caller can see; an unknown id answers 404 and changes no run.
    const started = await request(ownerThread, { action: "run_now", triggerId: id });
    expect(started.status, JSON.stringify(started.body)).toBe(201);
    const runs = async () => ((await api("GET", "/api/routines")).runs as any[]).filter((run) => run.routineId === id);
    await expect.poll(async () => (await runs()).length, { timeout: hostTimeout(15_000) }).toBeGreaterThan(0);
    const unknownRun = async (action: "cancel" | "seen") => {
      const missing = await fetch(`${url}/api/routine-runs/run-does-not-exist/${action}`, { method: "POST", headers: { origin: url } });
      expect(missing.status, action).toBe(404);
    };
    // The run changes by itself until its report is posted. A cancel that reached it would keep it from completing;
    // compare the whole run only after that.
    await unknownRun("cancel");
    await expect.poll(async () => (await runs()).map((run) => [run.status, run.report?.state]), { timeout: hostTimeout(30_000) }).toEqual([["completed", "posted"]]);
    const before = JSON.stringify(await runs());
    await unknownRun("cancel");
    await unknownRun("seen");
    expect(JSON.stringify(await runs())).toBe(before);
    const seen = await fetch(`${url}/api/routine-runs/${(await runs())[0].id}/seen`, { method: "POST", headers: { origin: url } });
    expect(seen.status).toBe(200);
  } finally {
    globalThis.fetch = realFetch;
    if (restarted) await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
  }
}, hostTimeout(150_000));
