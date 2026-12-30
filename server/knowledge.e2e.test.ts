import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, onTestFinished, vi } from "vitest";

import { launchVerificationServer } from "../scripts/control-seira.ts";
import type { ToolScope } from "../shared/tool-scope.ts";
import { callTool, toolCallContextFromEnv, type ToolCallContext } from "./drivers/agents-call.ts";
import { availableTools, catalogProfileFromEnv } from "./drivers/agents-catalog.ts";
import { personKey } from "./person-key.ts";
import { removeTempDir } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { launchRestartableServer } from "./testing/restartable-server.ts";

type Bot = { id: string; threadId: string };

const knowledge = "/api/internal/knowledge";
const denied = { status: 404, body: { error: "Resource unavailable." } };
const search = { query: "inventory discrepancies" };

const read = (turn: ToolCallContext, uri: string, cursor?: unknown) =>
  turn.client.apiResponse(knowledge, { method: "POST", body: JSON.stringify({ uri, cursor }) });

/** The address a search gives the one skill about inventory. */
async function lookup(turn: ToolCallContext) {
  const result = await callTool("seira_read", search, turn);
  const uri = /skill:\/\/report-31\/[\w-]+/.exec(result.text)?.[0];
  expect(uri).toBeTruthy();
  return uri!;
}

function report(number: number, instructions: string) {
  const name = `report-${String(number).padStart(2, "0")}`;
  const description = number === 31 ? "Summarize inventory discrepancies." : `Prepare report ${number}.`;
  return { name, description, source: "template", enabled: true, text: `---\nname: ${name}\ndescription: ${description}\n---\n\n${instructions}\n` };
}

function turnGate() {
  const gates = mkdtempSync(join(tmpdir(), "seira-knowledge-"));
  onTestFinished(() => removeTempDir(gates));
  return join(gates, "finish");
}

/** Conversations on a server whose engine ends no turn before `finish`, so a test can make a running turn's own calls. */
function conversations({ url, dataDir }: { url: string; dataDir: string }, gate: string, headers: Record<string, string> = {}) {
  const api = async <T,>(method: string, path: string, body?: unknown, status = 200): Promise<T> => {
    const response = await fetch(url + path, {
      method, headers: { origin: url, "content-type": "application/json", ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const answer = await response.json();
    expect(response.status, `${method} ${path}: ${JSON.stringify(answer)}`).toBe(status);
    return answer as T;
  };
  const start = async (botId: string, threadId: string, marker: string, learn = false) => {
    await api("POST", `/api/bots/${botId}/messages`, { threadId, text: learn ? `/learn ${marker}` : marker, sendId: `knowledge-test-${marker}` }, 202);
    const file = join(dataDir, "fake-claude-dump.json");
    const dump = () => existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : undefined;
    await expect.poll(() => JSON.stringify(dump()?.prompt) ?? "", { timeout: hostTimeout(30_000) }).toContain(marker);
    const { mcpConfig, systemPrompt, prompt } = dump();
    const { env } = mcpConfig.mcpServers.agents;
    const turn = toolCallContextFromEnv(env);
    expect(turn.threadId).toBe(threadId);
    expect(turn.skillAuthoring).toBe(learn);
    const listed = availableTools(catalogProfileFromEnv(env)).map((tool) => tool.name);
    expect(listed.filter((name) => /skill|seira_read/.test(name))).toEqual(learn ? ["skills_list", "seira_read", "skill_manage"] : ["seira_read"]);
    return { turn, prompt: String(systemPrompt), asked: JSON.stringify(prompt) };
  };
  const finish = async () => {
    writeFileSync(gate, "finish");
    await expect.poll(async () => {
      const { bots } = await api<{ bots: { busy?: boolean }[] }>("GET", "/api/bots?messages=0");
      return bots.some((item) => item.busy);
    }, { timeout: hostTimeout(30_000) }).toBe(false);
    rmSync(gate);
  };
  return { api, start, finish };
}

async function launch() {
  const gate = turnGate();
  const fixture = await launchVerificationServer({ FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate });
  onTestFinished(async () => { writeFileSync(gate, "finish"); await fixture.close(); });
  return { dataDir: fixture.info.dataDir, ...conversations(fixture.info, gate) };
}

it("scopes discovery to a live agents turn, independently of permission to write skills", async () => {
  const { dataDir, api, start, finish } = await launch();
  const skills = Array.from({ length: 31 }, (_, i) =>
    report(i + 1, i === 30 ? `Private instructions: ${"数量".repeat(1600)}. End of report.` : "Prepare a summary."));
  await api("PATCH", "/api/config", { features: { skillAuthoring: false, skillReview: true }, newBotDefaults: { skills } });
  const { bot } = await api<{ bot: Bot }>("POST", "/api/bots", { name: "Scout" }, 201);
  const root = `/api/bots/${bot.id}`;
  const { task } = await api<{ task: { threadId: string } }>("POST", `${root}/tasks`, { title: "Independent review" }, 201);
  const { turn: first, prompt } = await start(bot.id, bot.threadId, "first-conversation");
  expect(prompt).not.toContain("Private instructions:");
  expect(prompt).not.toContain("skills_list");
  expect(await api("POST", knowledge, { uri: "seira://features" }, 401)).toHaveProperty("error");
  const features = await read(first, "seira://features");
  expect(features.status).toBe(200);
  expect(features.body.text).toContain("seira://android-usb");
  const help = await callTool("seira_read", { uri: "help://android-usb" }, first);
  expect(help.text).toContain("Device presence and USB authorization: unknown");
  const settings = await callTool("app_settings", { action: "get", id: "bots.skillReview" }, first);
  expect(JSON.parse(settings.text)).toMatchObject({ configured: { enabled: true }, effective: { enabled: false }, reason: "Skill authoring is off." });
  const product = await callTool("app_settings", { action: "features", query: "A2A" }, first);
  expect(product.text).toContain("seira://a2a-agents");
  expect(product.text).not.toContain("No page yet");
  for (const uri of ["settings://keys", "help://../config.json", "help://%2e%2e/settings", "seira://missing", "skill://forged", "https://example.com"]) {
    expect(await read(first, uri)).toMatchObject(denied);
  }
  const listing = await first.client.api("/api/internal/skills");
  expect(JSON.stringify(listing)).not.toContain(dataDir);
  expect(listing.skills).toContainEqual(expect.objectContaining({ name: "report-31", enabled: true, editable: false, uri: expect.stringMatching(/^skill:\/\/report-31\//) }));
  const list = await callTool("seira_read", {}, first);
  const cursor = /cursor=([\w-]+)/.exec(list.text)?.[1];
  expect(cursor).toBeTruthy();
  expect((await callTool("seira_read", { cursor }, first)).text).toContain("skill://report-31/");
  const uri = await lookup(first);
  const page = await read(first, uri);
  expect(page.status).toBe(200);
  expect(page.body.nextCursor).toBeTypeOf("string");
  const rest = await read(first, uri, page.body.nextCursor);
  expect(`${page.body.text}${rest.body.text}`).toBe(skills[30]!.text);
  expect(await read(first, uri, "invalid")).toMatchObject(denied);
  expect(await read(first, `${uri}/%2e%2e`)).toMatchObject(denied);
  expect(await callTool("seira_read", { uri, threadId: task.threadId }, first)).toMatchObject({ isError: true });
  const change = { action: "disable", skill_name: "report-31" };
  expect(await first.client.apiResponse("/api/internal/skills/stage", { method: "POST", body: JSON.stringify(change) })).toMatchObject({ status: 403 });
  await expect(callTool("skill_manage", change, first)).rejects.toThrow(/authoring is not enabled/);
  const { messages } = await api<{ messages: { card?: unknown }[] }>("GET", `/api/threads/${bot.threadId}/messages?limit=100`);
  expect(messages.some((message) => message.card)).toBe(false);

  await finish();
  const { turn: second } = await start(bot.id, task.threadId, "second-conversation");
  const secondUri = await lookup(second);
  expect(secondUri).not.toBe(uri);
  expect(await read(second, uri)).toMatchObject(denied);
  expect(await read(second, secondUri, page.body.nextCursor)).toMatchObject(denied);
  expect((await callTool("seira_read", { uri: secondUri }, second)).text).toContain("Private instructions:");
  await api("PATCH", `${root}/skills/report-31`, { enabled: false });
  expect(await read(second, secondUri)).toMatchObject(denied);
  expect(await callTool("seira_read", { uri: secondUri }, second)).toEqual({ isError: true, text: "Resource unavailable." });
  expect((await callTool("seira_read", search, second)).text).not.toContain("report-31");
  expect((await read(second, "help://settings")).status).toBe(200);
}, hostTimeout(90_000));

it("keeps one address for a skill from turn to turn, and answers it only for what the running turn may do now", async () => {
  const { api, start, finish } = await launch();
  await api("PATCH", "/api/config", { features: { skillAuthoring: false } });
  const { bot } = await api<{ bot: Bot }>("POST", "/api/bots", { name: "Scout" }, 201);
  const root = `/api/bots/${bot.id}`;
  const write = (edition: string) => api("POST", `${root}/skill-template`, report(31, `${edition} edition. ${"数量".repeat(1600)}`), 201);
  await write("First");
  const index = (prompt: string) => /Available skills \(.+(?:\n- skill:\/\/.+)+/.exec(prompt)?.[0];

  const first = await start(bot.id, bot.threadId, "first-turn");
  const uri = await lookup(first.turn);
  const page = await read(first.turn, uri);
  expect(page.body.text).toContain("First edition.");
  expect(page.body.nextCursor).toBeTypeOf("string");
  await finish();
  expect((await read(first.turn, uri)).status).toBe(401);
  expect((await first.turn.client.apiResponse("/api/internal/skills")).status).toBe(401);

  const second = await start(bot.id, bot.threadId, "second-turn");
  const listed = /skill:\/\/\S+(?=:)/.exec(index(first.prompt) ?? "")![0];
  expect(index(second.prompt)).toBe(index(first.prompt));
  expect((await read(second.turn, listed)).status).toBe(200);
  expect(await lookup(second.turn)).toBe(uri);
  const again = await read(second.turn, uri);
  expect(again.body.text).toBe(page.body.text);
  // A place in the text belongs to the turn that was reading it.
  expect(await read(second.turn, uri, page.body.nextCursor)).toMatchObject(denied);
  expect((await read(second.turn, uri, again.body.nextCursor)).status).toBe(200);

  await api("DELETE", `${root}/skills/report-31`);
  await write("Second");
  expect(await read(second.turn, uri)).toMatchObject(denied);
  const revised = await lookup(second.turn);
  expect(revised).not.toBe(uri);
  expect((await read(second.turn, revised)).body.text).toContain("Second edition.");

  const select = (toolScope: ToolScope | null) => api("PATCH", root, { toolScope });
  await select({ deny: ["mcp:agents:skills_list"] });
  expect((await read(second.turn, revised)).status).toBe(200);
  await expect(callTool("seira_read", search, second.turn)).rejects.toThrow("Resource unavailable.");
  await select({ deny: ["mcp:agents:seira_read"] });
  for (const address of [revised, listed, "help://settings", "seira://features"]) expect(await read(second.turn, address)).toMatchObject(denied);
  const found = await callTool("seira_read", search, second.turn);
  expect(found.text).toContain("report-31");
  expect(found.text).not.toContain("skill://");
  await select(null);
  expect((await read(second.turn, revised)).status).toBe(200);
}, hostTimeout(90_000));

it("shows a member's conversation no skill, in the running turn and the next, and keeps one its bot writes there for a card", async () => {
  const gate = turnGate();
  const owner = randomBytes(32).toString("base64url"), person = "helper@example.test";
  onTestFinished(() => { vi.unstubAllEnvs(); });
  for (const [name, value] of Object.entries({
    SEIRA_TEST_DESKTOP_OWNER_TOKEN: owner, FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate,
  })) vi.stubEnv(name, value);
  const server = await launchRestartableServer();
  onTestFinished(async () => { writeFileSync(gate, "finish"); await server.close(); });
  const { api, start, finish } = conversations(server, gate, { "x-seira-desktop-owner": owner });
  await api("PATCH", "/api/config", { features: { skillAuthoring: false, smartSetupChoices: false } });
  const { bot } = await api<{ bot: Bot }>("POST", "/api/bots", { name: "Scout" }, 201);
  await api("POST", `/api/bots/${bot.id}/skill-template`, report(31, "Count the shelves twice."), 201);
  await server.stop();
  const config = join(server.dataDir, "config.json");
  writeFileSync(config, JSON.stringify({ ...JSON.parse(readFileSync(config, "utf8")), shareComputer: { enabled: true }, signIn: { admins: [person], members: [] } }));
  writeFileSync(join(server.dataDir, "thread-starters.json"), JSON.stringify({ [bot.threadId]: personKey({ id: "", email: person }) }), { mode: 0o600 });
  await server.start();

  const first = await start(bot.id, bot.threadId, "an-admins-turn");
  const uri = await lookup(first.turn);
  expect((await read(first.turn, uri)).body.text).toContain("Count the shelves twice.");
  const refused = async (turn: ToolCallContext) => {
    for (const address of [uri, "help://settings"]) {
      expect(await callTool("seira_read", { uri: address }, turn)).toEqual({ isError: true, text: "Resource unavailable." });
    }
    await expect(callTool("seira_read", search, turn)).rejects.toThrow("This conversation can't see this bot's skills.");
  };
  await api("PATCH", "/api/config", { signIn: { admins: [], members: [person] } });
  await refused(first.turn);
  await finish();
  const second = await start(bot.id, bot.threadId, "a-members-turn");
  expect(first.prompt).toContain("skill://");
  expect(second.prompt).not.toContain("skill://");
  await refused(second.turn);
  await finish();

  await api("PATCH", "/api/config", { features: { skillAuthoring: true } });
  const third = await start(bot.id, bot.threadId, "a-members-idea", true);
  expect(third.asked).toContain("THE REQUEST:");
  await expect(callTool("skills_list", {}, third.turn)).rejects.toThrow("This conversation can't see this bot's skills.");
  const change = { action: "create", source: "conversation", skill_md: report(32, "Count the drawers.").text };
  expect((await callTool("skill_manage", change, third.turn)).isError).not.toBe(true);
  const { messages } = await api<{ messages: { card?: { answered?: string; skillRequest?: { name: string } } }[] }>("GET", `/api/threads/${bot.threadId}/messages`);
  const cards = messages.flatMap(({ card }) => card?.skillRequest ? [card] : []);
  expect(cards).toMatchObject([{ skillRequest: { name: "report-32" } }]);
  expect(cards[0]!.answered).toBeUndefined();
  const { skills } = await api<{ skills: { name: string }[] }>("GET", `/api/bots/${bot.id}/skills`);
  expect(skills.map((skill) => skill.name)).toEqual(["report-31"]);
}, hostTimeout(120_000));
