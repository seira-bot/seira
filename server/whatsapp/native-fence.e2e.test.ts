// A WhatsApp message on a real server with the fake engine and a stand-in WhatsApp program: what the bot's turn can
// reach and is told, what the conversation keeps, and that a server without the preview has none of it.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";

import { launchVerificationServer, runControlSeira, type VerificationServer } from "../../scripts/control-seira.ts";
import { hostTimeout } from "../testing/host-timeout.ts";
import { launchRestartableServer, type RestartableServer } from "../testing/restartable-server.ts";
import { chatId } from "./agent-tools.ts";
import { openChatStore } from "./chat-store.ts";

const ANN = "1555010001@s.whatsapp.net", SELF = "1555010009@s.whatsapp.net";
let fixture: VerificationServer | undefined;
let folder: string | undefined;
let restartable: RestartableServer | undefined;
afterEach(async () => {
  await fixture?.close();
  fixture = undefined;
  await restartable?.close();
  restartable = undefined;
  vi.unstubAllEnvs();
  if (folder) rmSync(folder, { recursive: true, force: true });
  folder = undefined;
});

const appApi = (url: string) => async (method: string, path: string, body?: unknown, status?: number) => {
  const response = await fetch(url + path, { method, headers: { "content-type": "application/json", origin: url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await response.json() as any;
  if (status === undefined) expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBeLessThan(300);
  else expect(response.status, `${method} ${path}: ${JSON.stringify(value)}`).toBe(status);
  return value;
};

/** Empty for a temporary file that is gone by now. */
const bytesOf = (file: string): Buffer => { try { return readFileSync(file); } catch { return Buffer.alloc(0); } };

/** The files of Seira that hold the words, besides the chat store. The dump is what the fake engine got. */
const filesWith = (dir: string, words: string): string[] => (readdirSync(dir, { recursive: true, withFileTypes: true }))
  .filter((entry) => entry.isFile()).map((entry) => join(entry.parentPath, entry.name))
  .filter((file) => !file.startsWith(join(dir, "wa", sep)) && !file.endsWith("fake-claude-dump.json") && bytesOf(file).includes(words));

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };

/** A script, because the server starts the program with no arguments. */
function program(): { path: string; bytes: Buffer } {
  folder = mkdtempSync(join(tmpdir(), "seira-wa-program-"));
  const live = (id: string, more: object) => ({ type: "msg", number: "n1", eid: id, source: "live", message: { chat: ANN, id, sender: ANN, from_me: false, at: Date.now(), kind: "text", text: "whatsapp-words-marker", ...more } });
  const emit = [live("e1", {})];
  const args = [fileURLToPath(new URL("../testing/fake-seira-wa.mjs", import.meta.url)), "--numbers=n1", `--account=${SELF}`, "--echo=before", `--log=${join(folder, "received.jsonl")}`, `--unconfirmed=${join(folder, "unconfirmed.json")}`];
  writeFileSync(join(folder, "unconfirmed.json"), JSON.stringify(emit));
  const path = join(folder, "seira-wa");
  writeFileSync(path, `#!/bin/sh\necho $$ > '${join(folder, "pid")}'\nexec ${[process.execPath, ...args].map((arg) => `'${arg}'`).join(" ")}\n`);
  return { path, bytes: readFileSync(path) };
}

async function install(url: string, bytes: Buffer): Promise<void> {
  const installed = await fetch(`${url}/api/whatsapp/install/file`, { method: "POST", headers: { "content-type": "application/octet-stream", origin: url }, body: new Uint8Array(bytes) });
  expect(installed.status, await installed.text()).toBeLessThan(300);
}

// The stand-in is a shell script.
it.skipIf(process.platform === "win32")("a WhatsApp message gets one fenced turn, and a person who writes in that conversation gets the same fence", async () => {
  const { path, bytes } = program();
  const routes = join(folder!, "calls.json");
  // The engine calls the tools through the real tool server, as the model would.
  const agents = (name: string, input: object) => ({ name, server: "agents", input });
  writeFileSync(routes, JSON.stringify({
    "UNTRUSTED WHATSAPP": [
      agents("whatsapp_read", { action: "search", query: "whatsapp-words-marker" }),
      agents("whatsapp_send", { to: "+1555010002", text: "elsewhere-words-marker" }),
      agents("session_search", { query: "elsewhere-words-marker" }),
      agents("whatsapp_reply", { text: "reply-words-marker" }),
    ],
    "own-conversation-request": [
      agents("whatsapp_read", { action: "read", chat: chatId("n1", ANN) }),
      agents("whatsapp_send", { to: chatId("n1", ANN), text: "sent-words-marker" }),
      agents("whatsapp_send", { to: "+1555010002", text: "elsewhere-words-marker" }),
      // It does not say for certain which tool runs.
      { name: "mcp__agents__use_tool", input: { arguments: { name: "list_bots", text: "elsewhere-words-marker" } }, output: "elsewhere-words-marker" },
    ],
  }));
  fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_HOOKS: "1", FAKE_CLAUDE_TOOL_ROUTES: routes, SEIRA_TEST_WHATSAPP_PROGRAM: path });
  const { url, dataDir } = fixture.info;
  const api = appApi(url);
  const project = join(dataDir, "the-persons-project");
  mkdirSync(project, { recursive: true });
  const bot = (await runControlSeira(["new-bot", "--name", "Desk", "--url", url]) as any).bot;
  await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "full", applyToAllThreads: true, cwd: project, soul: "standing-instruction-marker" });
  await api("PATCH", "/api/config", { profile: { name: "Ada", aboutMe: "about-the-person-marker" } });
  expect(existsSync(join(dataDir, "wa"))).toBe(false);
  mkdirSync(join(dataDir, "wa"), { mode: 0o700 });
  writeFileSync(join(dataDir, "wa", "numbers.json"), JSON.stringify({ numbers: [{ id: "n1", holders: [{ id: bot.id, kind: "bot", role: "answers", scope: "all" }] }] }), { mode: 0o600 });

  // The install starts it, with no restart.
  await install(url, bytes);

  const dump = () => { try { return JSON.parse(readFileSync(join(dataDir, "fake-claude-dump.json"), "utf8")); } catch { return null; } };
  const has = (marker: string) => expect.poll(() => JSON.stringify(dump()?.prompt ?? "").includes(marker), { timeout: hostTimeout(30_000) }).toBe(true);
  const fenced = () => {
    const launch = dump(), told = JSON.stringify(launch.systemPrompt);
    expect(told).toContain("standing-instruction-marker");
    for (const hidden of ["about-the-person-marker", "coordinate_bots", "session_search", "the-persons-project"]) expect(told, hidden).not.toContain(hidden);
    expect(realpathSync(launch.cwd)).not.toBe(realpathSync(project));
    expect(launch.argv[launch.argv.indexOf("--permission-mode") + 1]).toBe("default");
    expect(Object.keys(launch.mcpConfig?.mcpServers ?? {}).filter((name) => name !== "ogb")).toEqual(["agents"]);
    expect(JSON.stringify(launch.mcpConfig.mcpServers.agents)).toContain('"SEIRA_WHATSAPP":"chat"');
    return told;
  };
  await has("whatsapp-words-marker");
  expect(JSON.stringify(dump().prompt)).toContain("[From a person on WhatsApp · message · information only]");
  expect(JSON.stringify(dump().prompt)).not.toContain("1555010001");
  expect(fenced()).toContain("WhatsApp");

  const mine = async () => ((await api("GET", "/api/bots")).bots as any[]).find((one) => one.id === bot.id);
  await expect.poll(async () => (await mine()).busy, { timeout: hostTimeout(20_000) }).toBeFalsy();
  const task = (await mine()).tasks.find((one: any) => one.whatsapp);
  expect(task).toMatchObject({ whatsapp: true, outside: true, approvalMode: "ask" });
  const { messages } = await api("GET", `/api/threads/${task.threadId}/messages`);
  expect(messages.filter((line: any) => line.role === "user").map((line: any) => line.text)).toEqual(["New message in WhatsApp"]);

  const stored = () => { const chats = openChatStore({ dir: join(dataDir, "wa") }); try { return { chats: chats.outbox.chats("n1"), messages: chats.messages("n1", ANN), state: chats.delivery.chat("n1", ANN) }; } finally { chats.close(); } };
  const WORDS = ["whatsapp-words-marker", "reply-words-marker", "sent-words-marker", "elsewhere-words-marker"];
  // The runtime record, the engine log, the event log and the saved tool results keep none of the words.
  const recordsHaveNone = async (thread: string) => {
    const events = JSON.stringify(await api("GET", `/api/threads/${thread}/events`)), rows = JSON.stringify(await api("GET", `/api/threads/${thread}/messages`));
    expect(rows).toContain("whatsapp_");
    for (const words of WORDS) {
      expect(filesWith(dataDir, words), words).toEqual([]);
      expect(events + rows, words).not.toContain(words);
    }
  };
  const calls = (rows: any[]) => rows.filter((line) => line.tool?.name?.includes("whatsapp_") || line.tool?.name?.includes("session_search")).map((line) => [line.tool.name.replace(/^.*__/u, ""), line.tool.ok]);
  expect(calls(messages)).toEqual([["whatsapp_read", true], ["whatsapp_send", false], ["session_search", false], ["whatsapp_reply", true]]);
  // The answer came back before the engine said that it left: one message, by the bot, and no quiet period.
  expect(stored()).toMatchObject({ chats: [ANN], messages: [{ id: "e1" }, { text: "reply-words-marker", fromMe: true, by: bot.id }], state: { waiting: false, owner: { bot: bot.id } } });
  expect(stored().state.quietUntil).toBeUndefined();
  await recordsHaveNone(task.threadId);

  // In the bot's own conversation the person asks, and the bot writes only in the chat that it read.
  const own = (await mine()).threadId;
  // At Ask no question comes up for these tools, and Claude refuses Full access to an administrator account.
  await api("PATCH", `/api/bots/${bot.id}`, { approvalMode: "ask", applyToAllThreads: true });
  await api("POST", `/api/bots/${bot.id}/messages`, { text: "own-conversation-request", threadId: own });
  const ownRows = async () => (await api("GET", `/api/threads/${own}/messages`)).messages as any[];
  await expect.poll(async () => calls(await ownRows()), { timeout: hostTimeout(40_000) }).toEqual([["whatsapp_read", true], ["whatsapp_send", true], ["whatsapp_send", false]]);
  await expect.poll(async () => (await mine()).busy, { timeout: hostTimeout(20_000) }).toBeFalsy();
  expect(stored()).toMatchObject({ chats: [ANN], messages: [{}, {}, { text: "sent-words-marker", by: bot.id }] });
  await recordsHaveNone(own);

  await api("POST", `/api/bots/${bot.id}/messages`, { text: "persons-line-marker", threadId: task.threadId });
  await has("persons-line-marker");
  fenced();
  // A session of an earlier turn would still hold words that the chat store forgot.
  expect(dump().argv).not.toContain("--resume");
  expect(JSON.stringify(dump().prompt)).not.toContain("whatsapp-words-marker");

  await api("POST", `/api/whatsapp/numbers/n1/chats/${chatId("n1", ANN)}/answer-now`, {});
  await api("POST", `/api/whatsapp/numbers/n1/chats/${chatId("n1", "nobody@lid")}/answer-now`, {}, 404);
  // The one bot of the number has the chat already, and nobody else can take it.
  await api("POST", `/api/whatsapp/numbers/n1/chats/${chatId("n1", ANN)}/hand-to`, { kind: "bot", id: "nobody" }, 409);

  const pid = Number(readFileSync(join(folder!, "pid"), "utf8"));
  expect(alive(pid)).toBe(true);
  await api("DELETE", "/api/whatsapp/install", {});
  await expect.poll(() => alive(pid), { timeout: hostTimeout(10_000) }).toBe(false);

  // More than one person uses the server now, so an install starts nothing.
  await api("PUT", "/api/config", { signIn: { admins: ["one@example.test", "two@example.test"] } });
  rmSync(join(folder!, "pid"));
  await install(url, bytes);
  await new Promise((done) => setTimeout(done, 1_000));
  expect(existsSync(join(folder!, "pid"))).toBe(false);
}, hostTimeout(120_000));

it.skipIf(process.platform === "win32")("starts with the server, and a restart in the middle of a turn leaves the chat to the person and runs no turn without its words", async () => {
  const { path, bytes } = program();
  for (const [name, value] of Object.entries({ FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_MODE: "hang", SEIRA_TEST_WHATSAPP_PROGRAM: path })) vi.stubEnv(name, value);
  restartable = await launchRestartableServer();
  const { url, dataDir } = restartable, api = appApi(url), wa = join(dataDir, "wa"), dump = join(dataDir, "fake-claude-dump.json");
  const bot = (await runControlSeira(["new-bot", "--name", "Desk", "--url", url]) as any).bot;
  mkdirSync(wa, { mode: 0o700 });
  writeFileSync(join(wa, "numbers.json"), JSON.stringify({ numbers: [{ id: "n1", holders: [{ id: bot.id, kind: "bot", role: "answers", scope: "all" }] }] }), { mode: 0o600 });
  await install(url, bytes);
  await expect.poll(() => bytesOf(dump).includes("whatsapp-words-marker"), { timeout: hostTimeout(30_000) }).toBe(true);
  await restartable.stop();
  for (const file of [dump, join(folder!, "pid")]) rmSync(file);
  await restartable.start();
  await expect.poll(() => existsSync(join(folder!, "pid")), { timeout: hostTimeout(15_000) }).toBe(true);
  const thread = async () => ((await api("GET", "/api/bots")).bots as any[]).find((one) => one.id === bot.id).tasks.find((one: any) => one.whatsapp);
  await expect.poll(async () => (await thread()).busy, { timeout: hostTimeout(15_000) }).toBe(false);
  await new Promise((done) => setTimeout(done, 3_000));
  expect(existsSync(dump)).toBe(false);
  // The person learns it in the conversation, once.
  const rows = (await api("GET", `/api/threads/${(await thread()).threadId}/messages`)).messages as any[];
  expect(rows.filter((row) => row.tool?.nameCode === "chat.notice.whatsappCutByRestart")).toHaveLength(1);
  await restartable.stop();
  const chats = openChatStore({ dir: wa });
  try {
    expect(chats.delivery.chat("n1", ANN).waiting).toBe(true);
    expect(chats.delivery.dueChats()).toEqual([]);
  } finally {
    chats.close();
  }
}, hostTimeout(120_000));

it.skipIf(process.platform === "win32")("the calls of a turn reach only what its conversation may use, with the credential of the turn itself", async () => {
  const { path, bytes } = program();
  for (const [name, value] of Object.entries({ FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_MODE: "hang", SEIRA_TEST_WHATSAPP_PROGRAM: path })) vi.stubEnv(name, value);
  restartable = await launchRestartableServer();
  const { url, dataDir } = restartable, api = appApi(url), wa = join(dataDir, "wa"), dump = join(dataDir, "fake-claude-dump.json");
  const bot = (await runControlSeira(["new-bot", "--name", "Desk", "--url", url]) as any).bot;
  mkdirSync(wa, { mode: 0o700 });
  writeFileSync(join(wa, "numbers.json"), JSON.stringify({ numbers: [{ id: "n1", holders: [{ id: bot.id, kind: "bot", role: "answers", scope: "all" }] }] }), { mode: 0o600 });
  /** Calls a route as the turn that runs now and that got these words. */
  const asTurn = async (words: string) => {
    await expect.poll(() => bytesOf(dump).includes(words), { timeout: hostTimeout(30_000) }).toBe(true);
    const { env } = JSON.parse(readFileSync(dump, "utf8")).mcpConfig.mcpServers.agents;
    return async (route: string, args: object) => {
      const answer = await fetch(`${url}${route}`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${env.SEIRA_COMMS_TOKEN}` }, body: JSON.stringify({ args }) });
      return [answer.status, JSON.stringify(await answer.json())] as const;
    };
  };
  const read = "/api/internal/whatsapp/read", chats = { action: "chats" };

  await install(url, bytes);
  const inChat = await asTurn("whatsapp-words-marker");
  expect(await inChat(read, { action: "read" })).toMatchObject([200, expect.stringContaining("whatsapp-words-marker")]);
  for (const route of ["/api/internal/whatsapp/send", "/api/internal/session-search", "/api/internal/threads"]) expect((await inChat(route, chats))[0], route).toBe(403);

  const own = (await api("GET", "/api/bots")).bots.find((one: any) => one.id === bot.id).tasks.find((one: any) => !one.whatsapp).threadId;
  await api("POST", `/api/bots/${bot.id}/messages`, { text: "first-own-marker", threadId: own });
  expect(await (await asTurn("first-own-marker"))(read, chats)).toMatchObject([200, expect.stringContaining(chatId("n1", ANN))]);

  // The same line in a conversation that somebody outside started.
  await restartable.stop();
  const file = join(dataDir, "bots.json"), bots = JSON.parse(readFileSync(file, "utf8"));
  bots[0].tasks.find((one: any) => one.threadId === own).outside = true;
  writeFileSync(file, JSON.stringify(bots));
  await restartable.start();
  await api("POST", `/api/bots/${bot.id}/messages`, { text: "second-own-marker", threadId: own });
  expect(await (await asTurn("second-own-marker"))(read, chats)).toMatchObject([409, expect.stringContaining("only when a person asks")]);
}, hostTimeout(120_000));

it.skipIf(process.platform === "win32")("gives the chats to no engine that does not report exact tool names, also when a person asks", async () => {
  const { path, bytes } = program();
  vi.stubEnv("SEIRA_TEST_WHATSAPP_PROGRAM", path);
  restartable = await launchRestartableServer();
  const { url, dataDir } = restartable, api = appApi(url), wa = join(dataDir, "wa"), dump = join(dataDir, "fake-acp-dump.json");
  const bot = (await runControlSeira(["new-bot", "--name", "Desk", "--url", url]) as any).bot;
  await restartable.stop();
  const file = join(dataDir, "config.json"), config = JSON.parse(readFileSync(file, "utf8"));
  config.instances.grok = { driver: "grokAgent", environment: { FAKE_ACP_MODE: "hang", FAKE_ACP_DUMP: dump }, config: { cli: fileURLToPath(new URL("../testing/fake-acp-cli.ts", import.meta.url)), fullAuto: false } };
  writeFileSync(file, JSON.stringify(config));
  mkdirSync(wa, { mode: 0o700 });
  writeFileSync(join(wa, "numbers.json"), JSON.stringify({ numbers: [{ id: "n1", holders: [{ id: bot.id, kind: "bot", role: "answers", scope: "all" }] }] }), { mode: 0o600 });
  await restartable.start();
  await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: { instanceId: "grok", model: "fake-model" } });
  await install(url, bytes);
  await api("POST", `/api/bots/${bot.id}/messages`, { text: "What is new?", threadId: bot.threadId });
  const servers = () => (JSON.parse(readFileSync(`${dump}.mcp.json`, "utf8")) as { name: string; env: { name: string; value: string }[] }[]);
  await expect.poll(() => existsSync(`${dump}.mcp.json`), { timeout: hostTimeout(30_000) }).toBe(true);
  const token = servers().find((one) => one.name === "agents")!.env.find((one) => one.name === "SEIRA_COMMS_TOKEN")!.value;
  const answer = await fetch(`${url}/api/internal/whatsapp/read`, { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` }, body: JSON.stringify({ args: { action: "chats" } }) });
  expect([answer.status, JSON.stringify(await answer.json())]).toMatchObject([409, expect.stringContaining("only when a person asks")]);
}, hostTimeout(120_000));

it("a server without the preview has no route, no folder and no program of it", async () => {
  fixture = await launchVerificationServer({ ...process.env, FAKE_CLAUDE_VERSION: "2.1.284", SEIRA_TEST_WHATSAPP_PROGRAM: "" });
  const { url, dataDir } = fixture.info;
  expect(await appApi(url)("POST", `/api/whatsapp/numbers/n1/chats/${chatId("n1", ANN)}/answer-now`, {}, 404)).toMatchObject({ code: "not_available" });
  expect(existsSync(join(dataDir, "wa"))).toBe(false);
  expect(existsSync(join(dataDir, "tools", "whatsapp"))).toBe(false);
}, hostTimeout(60_000));
