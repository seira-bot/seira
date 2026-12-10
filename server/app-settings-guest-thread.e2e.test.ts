// A real server and the real injected agents proxy; only the provider's planning is scripted (room-handoff-agent).
// The computer is shared and a conversation on it was opened by another person, so every turn in it runs as a guest's.
// The owner's own typed line there may ask for a setting, but nothing applies before the owner's tap on a private card.
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchVerificationServer, verificationServerArgs, verificationServerEnvironment, type VerificationServer } from "../scripts/control-seira.ts";
import { personKey } from "./person-key.ts";
import { waitForExit } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { readJsonLines } from "./testing/json-lines.ts";
import { readRegistry, writeRegistry } from "./testing/registry.ts";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const GUEST = personKey({ id: "", email: "guest@example.test" });
const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from("a picture")]);
const owner = randomBytes(32).toString("base64url");
const realFetch = globalThis.fetch;
let fixture: VerificationServer;
let server: ChildProcess | undefined;
let url: string;
let dataDir: string;
let planPath: string;
let bot: { id: string; threadId: string };
let guestThread: string;
let clientDevice: string;
const plans: Record<string, { script: unknown[] }> = {};

// Every request is the desktop owner's, unless it carries a device token of its own.
const api = async (method: string, path: string, body?: unknown, status = 200, token?: string) => {
  const response = await realFetch(url + path, {
    method, headers: { "content-type": "application/json", origin: url, ...(token ? { authorization: `Bearer ${token}` } : { "x-seira-desktop-owner": owner }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000),
  });
  const result = await response.json() as any;
  expect(response.status, `${method} ${path}: ${JSON.stringify(result).slice(0, 400)}`).toBe(status);
  return result;
};
const config = () => JSON.parse(readFileSync(join(dataDir, "config.json"), "utf8"));
const botNow = async () => (await api("GET", "/api/bots")).bots.find((one: any) => one.id === bot.id);
const messages = async (threadId: string) => (await api("GET", `/api/threads/${threadId}/messages?limit=200`)).messages as any[];
const pictureCards = async (threadId: string) => (await messages(threadId)).filter((message) => message.card?.appSettingRequest?.settingId === "bots.picture");
const providerTurns = (): any[] => readJsonLines(`${planPath}.evidence.jsonl`);
const step = (args: Record<string, unknown>, expectError = false) => ({ tool: "app_settings", arguments: args, expectError });
const results = (turn: any) => turn.evidence.filter((entry: any) => entry.step).map((entry: any) => ({
  isError: Boolean(entry.response.error || entry.response.result?.isError),
  text: (entry.response.result?.content ?? []).map((part: any) => part.text).join("\n") || JSON.stringify(entry.response.error ?? null),
}));
const idle = () => expect.poll(async () => (await api("GET", "/api/bots")).bots.every((one: any) => !one.busy), { timeout: 20_000 }).toBe(true);
const finished = async (key: string, threadId = guestThread) => {
  let turn: any;
  await expect.poll(() => (turn = providerTurns().find((candidate) => candidate.planKey === key)) !== undefined, {
    timeout: 30_000,
  }).toBe(true).catch(async (error) => {
    const seen = providerTurns().map((one) => ({ planKey: one.planKey, unplanned: one.unplanned }));
    const lines = (await messages(threadId)).slice(-4).map((message) => ({ role: message.role, kind: message.kind, text: String(message.text ?? "").slice(0, 300) }));
    throw new Error(`${error.message} Turns seen: ${JSON.stringify(seen)}. Last lines: ${JSON.stringify(lines)}`);
  });
  await idle();
  return turn;
};
const script = (key: string, match: string, steps: unknown[]) => {
  plans[bot.id]!.script.push({ key, match: [match], steps, reply: `Done: ${key}`, timeoutMs: 30_000 });
  writeFileSync(planPath, JSON.stringify(plans));
};

beforeAll(async () => {
  globalThis.fetch = (input, init = {}) => realFetch(input, { ...init, headers: { ...Object.fromEntries(new Headers(init.headers)), "x-seira-desktop-owner": owner } });
  const parentEnv = { ...process.env, SEIRA_TEST_DESKTOP_OWNER_TOKEN: owner, FAKE_CLAUDE_VERSION: "2.1.284" };
  fixture = await launchVerificationServer(parentEnv, undefined, undefined, undefined, undefined, { scripted: true });
  ({ url, dataDir } = fixture.info);
  planPath = join(dataDir, "room-plan.json");
  const created = (await api("POST", "/api/bots", { name: "Setter" }, 201)).bot;
  bot = { id: created.id, threadId: created.threadId };
  guestThread = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Opened by another person" }, 201)).task.threadId;
  plans[bot.id] = { script: [] };
  writeFileSync(planPath, JSON.stringify(plans));

  // Fixture setup, not a production grant: the stopped fixture's own bot is put on Full access on disk, the computer is
  // shared, and the second conversation is recorded as opened by a person who is not an admin.
  await waitForExit(fixture.child, { signal: "SIGTERM" });
  const saved = readRegistry(dataDir).bots;
  const setter = saved.find((one: any) => one.id === bot.id);
  setter.approvalMode = "full"; setter.autoApprove = false;
  for (const task of setter.tasks) { task.approvalMode = "full"; task.autoApprove = false; }
  writeRegistry(dataDir, { bots: saved });
  writeFileSync(join(dataDir, "config.json"), JSON.stringify({ ...config(), shareComputer: { enabled: true } }, null, 2));
  writeFileSync(join(dataDir, "thread-starters.json"), JSON.stringify({ [guestThread]: GUEST }), { mode: 0o600 });
  const env = verificationServerEnvironment(parentEnv, dataDir, Number(new URL(url).port));
  const log = openSync(fixture.info.logPath, "a", 0o600);
  server = spawn(process.execPath, verificationServerArgs(env), { cwd: ROOT, env, stdio: ["ignore", log, log] });
  closeSync(log);
  for (const deadline = Date.now() + 30_000; ;) {
    if (server.exitCode !== null) throw new Error(`restarted server exited; see ${fixture.info.logPath}`);
    try { if ((await realFetch(`${url}/api/health`, { signal: AbortSignal.timeout(1000), headers: { "x-seira-desktop-owner": owner } })).ok) break; } catch {}
    if (Date.now() > deadline) throw new Error(`restarted server did not start; see ${fixture.info.logPath}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  expect((await botNow()).approvalMode).toBe("full");
  const second = await api("POST", "/api/auth/pairing", { label: "Second device", scopes: ["client"] });
  clientDevice = (await api("POST", "/api/auth/pair", { code: second.code })).token;
}, hostTimeout(120_000));

afterAll(async () => {
  globalThis.fetch = realFetch;
  await waitForExit(server, { signal: "SIGTERM" });
  await fixture?.close();
});

it("the owner's typed request for a picture in a conversation another person opened waits on a private card, changes nothing before the tap, and only the owner's Apply gives the picture", async () => {
  // A conversation another person opened reads only its own folder, never the bot's base workspace.
  const workspace = join(dataDir, "task-workspaces", bot.id, guestThread);
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(workspace, "face.png"), PNG);
  const picture = JSON.stringify({ botId: bot.id, path: join(workspace, "face.png") });
  expect(await botNow()).toMatchObject({ avatarUrl: null });

  script("PICTURE", "PICTURE:", [step({ action: "set", id: "bots.picture", value: picture })]);
  script("PICTURE-HEARD", "The user applied the change", []);
  await api("POST", `/api/bots/${bot.id}/messages`, { threadId: guestThread, text: "PICTURE: please use face.png as your picture." }, 202);
  const [asked] = results(await finished("PICTURE"));
  expect(asked).toMatchObject({ isError: false, text: expect.stringMatching(/^A card asking the user to apply this is in the conversation: .*Nothing has changed yet\./) });
  expect(await botNow(), "nothing changed before the tap").toMatchObject({ avatarUrl: null });

  const [waiting] = (await pictureCards(guestThread)).map((message) => message.card);
  expect(waiting).toMatchObject({ options: ["Apply", "Not now"], appSettingRequest: { settingId: "bots.picture", privateReview: true } });
  expect(waiting.autoApplied).toBeUndefined();
  expect(await pictureCards(bot.threadId), "no card in the owner's own conversation").toEqual([]);

  const reviewPath = `/api/threads/${guestThread}/app-settings/${waiting.requestId}/review`;
  expect(await api("POST", reviewPath)).toMatchObject({ after: expect.any(String) });
  expect((await api("POST", reviewPath, undefined, 403, clientDevice)).error).toBeTruthy();
  // A device that did not open this conversation cannot see it, so its tap learns nothing and applies nothing.
  const unseen = await api("POST", `/api/threads/${guestThread}/respond`, { requestId: waiting.requestId, behavior: "allow" }, 404, clientDevice);
  expect(unseen.error).toBe("no such conversation");
  expect(await botNow(), "a device that cannot see the conversation applies nothing").toMatchObject({ avatarUrl: null });

  expect(await api("POST", `/api/threads/${guestThread}/respond`, { requestId: waiting.requestId, behavior: "allow" })).toMatchObject({ ok: true });
  await finished("PICTURE-HEARD");
  const shown = await botNow();
  expect(shown.avatarUrl).toMatch(/^\/api\/attachments\/[\w-]+\.png$/);
  const served = await realFetch(url + shown.avatarUrl, { headers: { origin: url, "x-seira-desktop-owner": owner } });
  expect(Buffer.from(await served.arrayBuffer()).equals(PNG), "the stored copy is the picture").toBe(true);
  expect(config().shareComputer, "the computer stayed shared").toMatchObject({ enabled: true });
  expect((await pictureCards(guestThread)).at(-1)!.card).toMatchObject({ answered: "allow", appSettingRequest: { result: "applied" } });
}, hostTimeout(120_000));
