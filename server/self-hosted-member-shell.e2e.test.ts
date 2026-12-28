import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { closeSync, mkdtempSync, openSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

import { launchVerificationServer, runControlSeira, verificationServerArgs, verificationServerEnvironment } from "../scripts/control-seira.ts";
import { SessionRegistry } from "./sessions.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const MEMBER = "member@example.test";
const COLLEAGUE = "colleague@example.test";
const CAPABILITY_KEY = "self-hosted-member-capability";

it("runs a member's conversation on a shared self-hosted server without a shell", async () => {
  const dumps = mkdtempSync(join(tmpdir(), "self-hosted-member-"));
  const parentEnv = { ...process.env, FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_DUMP_DIR: dumps, SEIRA_TEST_INTERNAL_CAPABILITY_KEY: CAPABILITY_KEY };
  const fixture = await launchVerificationServer(parentEnv);
  const { url, dataDir } = fixture.info;
  let server: ChildProcess = fixture.child;
  let restarted = false;
  try {
    const bot = (await runControlSeira(["new-bot", "--name", "Scout", "--url", url]) as any).bot as { id: string };
    const peer = (await runControlSeira(["new-bot", "--name", "Peer", "--url", url]) as any).bot as { id: string };
    await waitForExit(server, { signal: "SIGTERM" });
    const configPath = join(dataDir, "config.json");
    writeFileSync(configPath, JSON.stringify({ ...JSON.parse(readFileSync(configPath, "utf8")), signIn: { admins: [], members: [MEMBER, COLLEAGUE], trusted: ["gone@example.test"] } }, null, 2));
    const registry = new SessionRegistry({ file: join(dataDir, "sessions.json"), emailScopes: () => ["client"] });
    const [token, colleaguesToken] = [MEMBER, COLLEAGUE].map((email) => registry.issue({ label: email, email, scopes: ["client"] }).token);
    registry.close();
    const env = verificationServerEnvironment(parentEnv, dataDir, Number(new URL(url).port));
    const log = openSync(fixture.info.logPath, "a", 0o600);
    server = spawn(process.execPath, verificationServerArgs(env), { cwd: ROOT, env, stdio: ["ignore", log, log] });
    restarted = true;
    closeSync(log);
    await expect.poll(async () => {
      try { return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(1_000) })).ok; } catch { return false; }
    }, { timeout: hostTimeout(30_000) }).toBe(true);
    // Trust saved for someone no longer on the users list is gone once the server has started.
    expect(JSON.parse(readFileSync(configPath, "utf8")).signIn.trusted).toEqual([]);

    const as = (person: string | undefined) => async (method: string, path: string, body?: unknown, status = 0) => {
      const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url, authorization: `Bearer ${person}` },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      const result = await response.json() as any;
      expect(status ? response.status === status : response.ok, `${method} ${path}: ${response.status} ${JSON.stringify(result)}`).toBe(true);
      return result;
    };
    const api = as(token), colleague = as(colleaguesToken);
    /** What the engine was started with for the turn that was asked this. Notes on other work come before what it was asked. */
    const argvOf = async (text: string) => {
      let argv: string[] = [];
      await expect.poll(() => {
        const turns = readdirSync(dumps).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(readFileSync(join(dumps, name), "utf8")) as { argv: string[]; prompt?: unknown });
        argv = turns.find((turn) => JSON.stringify(turn.prompt ?? "").split("</system-reminder>").at(-1)!.includes(text))?.argv ?? [];
        return argv.length > 0;
      }, { timeout: hostTimeout(30_000) }).toBe(true);
      return argv;
    };
    const turnArgv = async (threadId: string) => {
      const text = `hello ${randomUUID()}`;
      await api("POST", `/api/bots/${bot.id}/messages`, { text, threadId });
      return argvOf(text);
    };
    const confinedTurn = async (threadId: string) => {
      const argv = await turnArgv(threadId);
      expect(argv).toContain("--restricted");
      expect(argv[argv.indexOf("--permission-mode") + 1]).toBe("default");
      expect(argv[argv.indexOf("--tools") + 1]).not.toMatch(/Bash/);
      expect(argv).toContain("--strict-mcp-config");
    };
    // Their first line in the owner's own conversation already runs without a shell.
    const mainThread = (await api("GET", "/api/bots")).bots.find((candidate: any) => candidate.id === bot.id).threadId as string;
    await confinedTurn(mainThread);
    await confinedTurn(((await api("POST", `/api/bots/${bot.id}/tasks`, { title: "member" })).task as { threadId: string }).threadId);

    // The admin writes last in the conversation the member wrote in; work it hands on still opens confined.
    const owner = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
      const response = await fetch(url + path, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as any };
    };
    expect((await owner("POST", `/api/bots/${bot.id}/messages`, { text: "carry on", threadId: mainThread })).status).toBe(202);
    // A capability minted while that turn runs ends with it, so mint once the turn is over.
    await expect.poll(async () => {
      const started = readdirSync(dumps).some((name) => name.endsWith(".json") && readFileSync(join(dumps, name), "utf8").includes("carry on"));
      return started && !(await owner("GET", "/api/bots")).body.bots.find((candidate: any) => candidate.id === bot.id).busy;
    }, { timeout: hostTimeout(30_000) }).toBe(true);
    const capability = async (botId: string, threadId: string) =>
      (await owner("POST", "/api/testing/internal-capability", { botId, threadId }, { "x-seira-test-capability": CAPABILITY_KEY })).body.token as string;
    const before = new Set(((await owner("GET", "/api/bots")).body.bots.find((candidate: any) => candidate.id === peer.id).tasks as { threadId: string }[]).map((task) => task.threadId));
    const handed = await owner("POST", "/api/internal/coordinate-bots", { botIds: [peer.id], message: "Please check this.", reply: "none", thread: "new" },
      { authorization: `Bearer ${await capability(bot.id, mainThread)}` });
    expect(handed.status, JSON.stringify(handed.body)).toBe(200);
    let opened: string | undefined;
    await expect.poll(async () => {
      opened = ((await owner("GET", "/api/bots")).body.bots.find((candidate: any) => candidate.id === peer.id).tasks as { threadId: string }[])
        .map((task) => task.threadId).find((threadId) => !before.has(threadId));
      return opened;
    }, { timeout: hostTimeout(15_000) }).toBeTruthy();
    const proposed = await owner("POST", "/api/internal/profile-requests", { fromBotId: peer.id, fromThreadId: opened, changes: { title: "Scout" }, reason: "asked" },
      { authorization: `Bearer ${await capability(peer.id, opened!)}` });
    expect(proposed.body.state, JSON.stringify(proposed.body)).toBe("pending");

    // An admin always allows the member: Settings reads the trust back, the member does not, and their next conversation keeps the bot's level.
    expect((await owner("PUT", "/api/config", { signIn: { trusted: [MEMBER] } })).status).toBe(200);
    expect((await owner("GET", "/api/config")).body.signIn.trusted).toEqual([MEMBER]);
    expect((await api("GET", "/api/config")).signIn.trusted).toBeUndefined();
    const trustedThread = ((await api("POST", `/api/bots/${bot.id}/tasks`, { title: "trusted" })).task as { threadId: string }).threadId;
    expect(await turnArgv(trustedThread)).not.toContain("--restricted");
    expect((await owner("PUT", "/api/config", { signIn: { trusted: [] } })).status).toBe(200);
    expect((await owner("GET", "/api/config")).body.signIn.trusted).toEqual([]);
    await confinedTurn(trustedThread);

    // A todo opens as its maker, or as the user who changed what it says, and lists each user's change until it is back as it was.
    const later = () => ({ kind: "at", at: Date.now() + 3_600_000 });
    const ownersTodo = async (title: string, botId = bot.id) => (await owner("POST", "/api/todos", { todos: [{ title, botId, start: later() }] })).body.todos[0].id as string;
    const change = async (by: typeof api, id: string, patch: object) => ((await by("PATCH", `/api/todos/${id}`, patch)).todo.changes ?? []).map((one: any) => `${one.name} ${one.what}`) as string[];
    const started = async (id: string, title: string) => { await api("POST", `/api/todos/${id}/start`); return argvOf(title); };
    const chairs = await ownersTodo("Count the chairs"), lamps = await ownersTodo("Count the lamps"), doors = await ownersTodo("Count the doors");
    expect(await change(api, chairs, { start: later() })).toEqual([]);
    expect(await started(chairs, "Count the chairs")).not.toContain("--restricted");
    expect(await change(api, lamps, { title: "Dust the lamps" })).toEqual(["Member title"]);
    expect(await started(lamps, "Dust the lamps")).toContain("--restricted");
    await change(api, doors, { title: "Paint the doors" });
    expect(await change(api, doors, { title: "Count the doors" })).toEqual([]);
    expect(await started(doors, "Count the doors")).not.toContain("--restricted");
    // A trusted user's change leaves the member's todo the member's. The owner's opens as the trusted user once an admin no longer trusts them.
    expect((await owner("PUT", "/api/config", { signIn: { trusted: [COLLEAGUE] } })).status).toBe(200);
    const plants = (await api("POST", "/api/todos", { todos: [{ title: "Water the plants", note: "In the hall", botId: bot.id, start: later() }] })).todos[0].id as string;
    expect(await change(colleague, plants, { title: "Water all plants" })).toEqual(["Colleague title"]);
    expect(await started(plants, "Water all plants")).toContain("--restricted");
    const halls = await ownersTodo("Sweep the halls"), stairs = await ownersTodo("Sweep the stairs");
    for (const [id, title] of [[halls, "Sweep all halls"], [stairs, "Sweep all stairs"]] as const) expect(await change(colleague, id, { title })).toEqual(["Colleague title"]);
    expect(await started(halls, "Sweep all halls")).not.toContain("--restricted");
    expect((await owner("PUT", "/api/config", { signIn: { trusted: [] } })).status).toBe(200);
    expect(await started(stairs, "Sweep all stairs")).toContain("--restricted");
    // A move to a bot with a higher approval level counts, and a move away and back does not.
    for (const [id, approvalMode] of [[bot.id, "auto"], [peer.id, "ask"]]) expect((await owner("PATCH", `/api/bots/${id}`, { approvalMode })).status).toBe(200);
    const windows = await ownersTodo("Count the windows"), rugs = await ownersTodo("Count the rugs", peer.id);
    for (const botId of [peer.id, null, bot.id]) expect(await change(api, windows, { botId })).toEqual([]);
    expect(await change(api, rugs, { botId: bot.id })).toEqual(["Member bot"]);
    const daily = (await owner("POST", "/api/todos", { todos: [{ title: "Daily count", botId: bot.id, repeat: { time: "09:00", weekdays: [] } }] })).body.todos[0].id as string;
    expect((await api("PATCH", `/api/todos/${daily}`, { note: "Twice" }, 403)).errorKey).toBe("serverError.todo.repeats");
    // Delete takes the routine along, and Undo sets it up again.
    const dailyRoutines = async () => ((await owner("GET", "/api/routines")).body.routines as Array<{ name: string }>).filter((routine) => routine.name === "Daily count").length;
    /** Whether runs of this todo's routine have the owner's rights. */
    const ownersRun = async (id: string) => {
      const todo = ((await owner("GET", "/api/todos")).body.todos as Array<{ id: string; routineId: string }>).find((one) => one.id === id)!;
      return Object.hasOwn(JSON.parse(readFileSync(join(dataDir, "owner-routines.json"), "utf8")).routines, todo.routineId);
    };
    expect(await dailyRoutines()).toBe(1);
    expect((await owner("DELETE", `/api/todos/${daily}`)).status).toBe(200);
    expect(await dailyRoutines()).toBe(0);
    expect((await owner("POST", `/api/todos/${daily}/restore`)).status).toBe(200);
    expect(await dailyRoutines()).toBe(1);
    expect(await ownersRun(daily)).toBe(true);
    // A user's routine stays a user's when the owner deletes it and brings it back.
    const users = (await api("POST", "/api/todos", { todos: [{ title: "Users count", botId: bot.id, repeat: { time: "09:00", weekdays: [] } }] })).todos[0].id as string;
    expect(await ownersRun(users)).toBe(false);
    expect((await owner("DELETE", `/api/todos/${users}`)).status).toBe(200);
    expect((await owner("POST", `/api/todos/${users}/restore`)).status).toBe(200);
    expect(await ownersRun(users)).toBe(false);
    // Their conversation's bot can't change one for them.
    const refused = await owner("POST", "/api/internal/todos/update", { todoId: await ownersTodo("Count the keys"), title: "Take the keys" }, { authorization: `Bearer ${await capability(bot.id, mainThread)}` });
    expect(refused.status, JSON.stringify(refused.body)).toBe(403);
  } finally {
    if (restarted) await waitForExit(server, { signal: "SIGTERM" });
    await fixture.close();
    await removeTempDir(dumps);
  }
}, hostTimeout(120_000));
