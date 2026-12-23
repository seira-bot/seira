// Every way to start work, on a real server with the fake engine whose clone record holds it: nothing reaches the engine.
import { type ChildProcess, spawn } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";

import { launchVerificationServer, verificationServerArgs, verificationServerEnvironment, type VerificationServer } from "../../scripts/control-seira.ts";
import { waitForExit } from "../testing/cleanup.ts";
import { hostTimeout } from "../testing/host-timeout.ts";
import { DATA_FORMAT_FILE } from "../data-format.ts";
import { commitWithData } from "../testing/clone-copy.ts";
import { type CloneDrain, createCloneMove } from "./clone-move.ts";
import { CLONE_MOVE_FILE } from "./record.ts";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));
const calm: CloneDrain = { stop: async () => {}, idle: () => true };
const ENV = { ...process.env, FAKE_CLAUDE_VERSION: "2.1.284" };

let fixture: VerificationServer | undefined, child: ChildProcess | undefined, otherDir = "";
afterEach(async () => {
  await waitForExit(child, { signal: "SIGTERM" });
  await fixture?.close();
  if (otherDir) rmSync(otherDir, { recursive: true, force: true });
  fixture = child = undefined;
  otherDir = "";
});

const STATES = ["staged", "expired", "revoking", "revoked", "frozen", "unreadable"] as const;
type State = typeof STATES[number] | "committed" | "resumed";

/** Leaves this server's record in one state of a clone with another synthetic installation. */
async function record(dataDir: string, state: State): Promise<void> {
  for (const name of [CLONE_MOVE_FILE, DATA_FORMAT_FILE]) rmSync(join(dataDir, name), { force: true });
  if (otherDir) rmSync(otherDir, { recursive: true, force: true });
  otherDir = mkdtempSync(join(tmpdir(), "seira-clone-other-"));
  const here = createCloneMove({ dataDir, installation: readFileSync(join(dataDir, "environment-id"), "utf8").trim() });
  const there = createCloneMove({ dataDir: otherDir, installation: "the-other-server" });
  const isSource = ["frozen", "resumed"].includes(state);
  const [source, target] = isSource ? [here, there] : [there, here];
  const { operation } = source.source.reserve(target.identity());
  const staged = target.target.stage({ operation, source: source.identity(), expiresAt: Date.now() + 3_600_000, busy: () => false });
  if (state === "staged") return;
  if (state === "expired") {
    target.target.expire(operation);
    const file = join(dataDir, CLONE_MOVE_FILE), ended = JSON.parse(readFileSync(file, "utf8"));
    // As after its clean-up, which would remove this test's bot.
    writeFileSync(file, JSON.stringify({ ...ended, target: { ...ended.target, cleaned: true } }));
    return;
  }
  if (state === "unreadable") { closeSync(openSync(join(dataDir, CLONE_MOVE_FILE), "w")); return; }
  commitWithData(target, operation, source.source.freeze(operation, { staged, busy: () => false, automations: () => [] }));
  if (state === "frozen" || state === "committed") return;
  const revoked = target.target.revoke(operation, source.source.undo(operation), state === "revoking" ? { ...calm, idle: () => false } : calm);
  if (state === "revoking") { await expect(revoked).rejects.toThrow("still working"); return; }
  const proof = await revoked;
  if (state === "revoked") return;
  source.source.resume(operation, proof);
  source.source.resumed(operation);
}

async function restart(env: NodeJS.ProcessEnv = ENV): Promise<void> {
  const { url, dataDir, logPath } = fixture!.info;
  const childEnv = verificationServerEnvironment(env, dataDir, Number(new URL(url).port));
  const log = openSync(logPath, "a", 0o600);
  child = spawn(process.execPath, verificationServerArgs(childEnv), { cwd: ROOT, env: childEnv, stdio: ["ignore", log, log] });
  closeSync(log);
  await expect.poll(async () => { try { return (await fetch(`${url}/api/health`)).ok; } catch { return false; } }, { timeout: hostTimeout(30_000), interval: 100 }).toBe(true);
}

const request = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
  const url = new URL(path, fixture!.info.url).href;
  const response = await fetch(url, { method, headers: { "content-type": "application/json", origin: fixture!.info.url, ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, body: await response.json() as any };
};
const made = async (method: string, path: string, body?: unknown) => {
  const answer = await request(method, path, body);
  expect(answer.status, `${method} ${path}: ${JSON.stringify(answer.body)}`).toBeLessThan(300);
  return answer.body;
};
const engineRan = () => existsSync(fixture!.fixtureDumpPath);

it("refuses every kind of start while the record holds this server, and works again once it may", async () => {
  fixture = await launchVerificationServer(ENV);
  const { dataDir } = fixture.info;
  const bot = (await made("GET", "/api/bots")).bots[0];
  const interval = (everyMinutes: number, anchorAt: number) => ({ type: "interval", everyMinutes, anchorAt });
  const routine = (await made("POST", "/api/routines", { name: "Check", prompt: "Check.", botId: bot.id, enabled: false, schedule: interval(60, Date.now() + 3_600_000) })).routine;
  await made("POST", "/api/routines", { name: "Due", prompt: "Due.", botId: bot.id, enabled: true, schedule: interval(5, Date.now() + 1_000) });
  const webhook = (await made("POST", "/api/webhooks", { name: "Leads", prompt: "Read the lead.", botId: bot.id })).credential;
  const botApi = await made("POST", `/api/bots/${bot.id}/bot-api`, { enabled: true });
  const room = (await made("POST", "/api/groups", { name: "Room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group;
  await waitForExit(fixture.child, { signal: "SIGTERM" });
  const configFile = join(dataDir, "config.json"), config = existsSync(configFile) ? JSON.parse(readFileSync(configFile, "utf8")) : {};
  writeFileSync(configFile, JSON.stringify({ ...config, features: { ...config.features, usbPhoneTakeover: true } }));

  for (const state of STATES) {
    await record(dataDir, state);
    rmSync(fixture.fixtureDumpPath, { force: true });
    await restart();
    const starts: Array<[string, Awaited<ReturnType<typeof request>>]> = [
      ["chat", await request("POST", `/api/bots/${bot.id}/messages`, { text: "Hi", threadId: bot.threadId })],
      ["room", await request("POST", `/api/groups/${room.id}/messages`, { text: "Hi" })],
      ["manual run", await request("POST", `/api/routines/${routine.id}/run`)],
      ["memory tidy", await request("POST", `/api/bots/${bot.id}/memory/tidy`)],
      ["webhook", await request("POST", webhook.url, { lead: "Ada" }, { "idempotency-key": `lead-${state}` })],
      ["bot API", await request("POST", botApi.url, { message: "Hi" }, { authorization: `Bearer ${botApi.key}` })],
    ];
    for (const [kind, answer] of starts) expect(answer.status, `${kind} while ${state}: ${JSON.stringify(answer.body)}`).toBe(409);
    expect((await request("DELETE", "/api/move/freeze", {})).body, "the local freeze is another one").toEqual({ frozen: false });
    expect((await request("POST", `/api/bots/${bot.id}/messages`, { text: "Hi", threadId: bot.threadId })).status, `after lifting the local freeze while ${state}`).toBe(409);
    expect((await request("GET", "/api/bots")).status).toBe(200);
    expect((await request("GET", "/api/usb-phones")).status, `a phone's screen while ${state}`).toBe(404);
    expect(engineRan(), `the engine ran while ${state}`).toBe(false);
    await waitForExit(child, { signal: "SIGTERM" });
  }

  for (const state of ["committed", "resumed"] as const) {
    await record(dataDir, state);
    rmSync(fixture.fixtureDumpPath, { force: true });
    await restart();
    expect((await request("GET", "/api/usb-phones")).status).toBe(200);
    expect((await request("POST", `/api/bots/${bot.id}/messages`, { text: "Hi", threadId: bot.threadId })).status).toBe(202);
    await expect.poll(engineRan, { timeout: hostTimeout(30_000) }).toBe(true);
    await waitForExit(child, { signal: "SIGTERM" });
  }
}, hostTimeout(240_000));

it("keeps a cut turn, a waiting message and a queued to-do through the hold, and takes them up when it ends", async () => {
  const hang = { ...ENV, FAKE_CLAUDE_MODE: "hang" };
  fixture = await launchVerificationServer(hang);
  const { dataDir } = fixture.info;
  const bot = (await made("GET", "/api/bots")).bots[0];
  await made("POST", `/api/bots/${bot.id}/messages`, { text: "First job", threadId: bot.threadId });
  await expect.poll(engineRan, { timeout: hostTimeout(30_000) }).toBe(true);
  await made("POST", `/api/bots/${bot.id}/messages`, { text: "Second job", threadId: bot.threadId });
  await made("POST", "/api/todos", { todos: [{ title: "Third job", botId: bot.id, start: { kind: "free" } }] });
  await waitForExit(fixture.child, { signal: "SIGKILL" });

  const texts = async () => JSON.stringify((await request("GET", `/api/threads/${bot.threadId}/messages?limit=200`)).body.messages);
  await record(dataDir, "frozen");
  rmSync(fixture.fixtureDumpPath, { force: true });
  await restart();
  const todos = async () => (await request("GET", "/api/todos")).body.todos as any[];
  const before = await todos();
  expect(before.map((todo) => todo.title)).toEqual(["Third job"]);
  // The to-do runner starts ten seconds after the server.
  await new Promise((resolve) => setTimeout(resolve, 12_000));
  expect(engineRan()).toBe(false);
  expect(await todos()).toEqual(before);
  expect(await texts()).not.toContain("could not start");
  await waitForExit(child, { signal: "SIGTERM" });

  await record(dataDir, "resumed");
  await restart();
  await expect.poll(engineRan, { timeout: hostTimeout(30_000) }).toBe(true);
  await expect.poll(texts, { timeout: hostTimeout(30_000) }).toContain("Second job");
}, hostTimeout(120_000));
