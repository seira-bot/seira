// A self-hosted server with one user on its sign-in list. The owner's own devices have no address: a computer and two phones
// with full access, and a phone paired with `seira pair --phone` (chat and approvals only).
// None of them is a user, so their conversations keep the bot's skills. Ada's show none, unless the engine can't hide its
// own, as Grok: a bot on it answers her too.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { callTool, toolCallContextFromEnv } from "./drivers/agents-call.ts";
import { SessionRegistry } from "./sessions.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { workerPort } from "./testing/worker-port.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const fake = (name: string) => join(SERVER_DIR, "testing", name);
const PORT = workerPort(28800, 3_900), BASE = `http://127.0.0.1:${PORT}`;
const CAPABILITY_KEY = "owner-devices-fixture-capability";
const ADA = "ada@example.test";
/** What sessions.json holds before the server starts. */
const DEVICES = {
  DESK: { label: "Owner's computer", scopes: ["admin", "client"] },
  OLD: { label: "Owner's old phone", scopes: ["admin", "client"] },
  NEW: { label: "Owner's new phone", scopes: ["admin", "client"] },
  PHONE: { label: "Owner's phone, paired with --phone", scopes: ["client"] },
  ADA: { label: "Ada", email: ADA, scopes: ["client"] },
} as const;
type Device = keyof typeof DEVICES;
type Bot = { id: string; threadId: string };
type Engine = "grok" | "claude" | "slow";
const devices = Object.keys(DEVICES) as Device[];

let child: ChildProcess, home: string, dumps: string, log = "";
const tokens = {} as Record<Device, string>, sessionIds = {} as Record<Device, string>;
const on: Record<string, { instanceId: string; model: string }> = {};

const call = async (method: string, path: string, body: unknown, headers: Record<string, string>): Promise<{ status: number; body: any }> => {
  const response = await fetch(BASE + path, { method, headers: { ...headers, ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  return { status: response.status, body: await response.json().catch(() => ({})) };
};
const api = (method: string, path: string, body?: unknown, as: Device = "DESK") => call(method, path, body, { authorization: `Bearer ${tokens[as]}` });
const ready = (what: string, read: () => Promise<unknown>) => vi.waitUntil(read, { timeout: hostTimeout(40_000), interval: 200 })
  .catch((cause: unknown) => { throw new Error(`${what} never came up:\n${log.slice(-3_000)}`, { cause }); });
const rows = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages`)).body.messages ?? []) as any[];
const replies = async (threadId: string) => (await rows(threadId)).filter((row) => row.role === "bot" && row.kind === "text").length;
const bots = async () => (await api("GET", "/api/bots?messages=0")).body.bots as any[];
/** The turns Claude got so far, each with its command line, folder, prompt and system prompt. */
const claudeTurns = (): any[] => readdirSync(dumps).filter((name) => name.endsWith(".json")).map((name) => JSON.parse(readFileSync(join(dumps, name), "utf8")));
/** The turn that got this line, and not yet the one said after it. */
const turnWith = (line: string, later?: string) => claudeTurns().find((turn) => {
  const prompt = JSON.stringify(turn.prompt);
  return prompt.includes(line) && !(later && prompt.includes(later));
});
const grokPrompts = () => { const file = join(home, "grok-requests.jsonl"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line.includes('"session/prompt"')).length : 0; };

async function start() {
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: join(SERVER_DIR, ".."), stdio: ["ignore", "pipe", "pipe"],
    env: { PATH: process.env.PATH, HOME: home, USERPROFILE: home, SEIRA_PORT: String(PORT), SEIRA_WEBHOOK_PORT: String(PORT + 1),
      SEIRA_TEST_INTERNAL_CAPABILITY_KEY: CAPABILITY_KEY, SEIRA_TEST_SEALED_PATH: "1", SEIRA_DISABLE_ANNOUNCEMENTS: "1" },
  });
  child.stdout!.on("data", (part) => (log += part));
  child.stderr!.on("data", (part) => (log += part));
  await ready("the server", async () => (await fetch(`${BASE}/api/health`).catch(() => null))?.ok);
  await ready("the engines", async () => {
    for (const { instanceId, models } of (await api("GET", "/api/instances")).body.instances ?? []) on[instanceId] = { instanceId, model: models?.default };
    return on.grok?.model && on.claude?.model && on.slow?.model;
  });
}
const stop = () => waitForExit(child, { signal: "SIGTERM" });

async function makeBot(name: string, engine: Engine) {
  const { bot } = (await api("POST", "/api/bots", { name })).body;
  expect((await api("PATCH", `/api/bots/${bot.id}`, { modelSelection: on[engine], approvalMode: "ask" })).status).toBe(200);
  return bot as Bot;
}
const openThread = async (bot: Bot, as: Device) => (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Plan" }, as)).body.task.threadId as string;
const answered = { status: 202, answered: true };
/** Sends as a device and waits for the answer; the server's own refusal otherwise. */
async function say(bot: Bot, threadId: string, text: string, as: Device) {
  const before = await replies(threadId);
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text }, as);
  if (sent.status !== 202) return { status: sent.status, error: sent.body.error, code: sent.body.code };
  await expect.poll(() => replies(threadId), { timeout: hostTimeout(25_000) }).toBeGreaterThan(before);
  await idle();
  return answered;
}
const idle = () => expect.poll(async () => (await bots()).some((one) => one.busy), { timeout: hostTimeout(15_000) }).toBe(false);
async function makeRoom(bot: Bot) {
  const { group } = (await api("POST", "/api/groups", { name: "Room", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).body;
  return group as { id: string; threadId: string };
}
/** Says a line in a room and waits for its bot's answer, or for the note that says why there is none. */
async function sayInRoom(room: { id: string; threadId: string }, text: string, as: Device) {
  const before = (await rows(room.threadId)).length;
  expect((await api("POST", `/api/groups/${room.id}/messages`, { text }, as)).status).toBe(202);
  const outcome = async () => (await rows(room.threadId)).slice(before).find((row) => row.role === "bot" && (row.kind === "text" || row.tool?.ok === false));
  await expect.poll(outcome, { timeout: hostTimeout(25_000) }).toBeTruthy();
  await idle();
  const row = await outcome();
  return row.kind === "text" ? "answered" : row.tool.name as string;
}
/** Has a bot hand work from this conversation to another bot, which gets it in a new conversation: the one returned. */
async function handOver(from: Bot, threadId: string, to: Bot) {
  const tasks = async () => (await bots()).find((one) => one.id === to.id).tasks.map((task: { threadId: string }) => task.threadId) as string[];
  const { token } = (await call("POST", "/api/testing/internal-capability", { botId: from.id, threadId }, { "x-seira-test-capability": CAPABILITY_KEY })).body, before = await tasks();
  const handed = await call("POST", "/api/internal/coordinate-bots", { botIds: [to.id], message: "Please check this.", reply: "none", thread: "new" }, { authorization: `Bearer ${token}` });
  expect(handed.status, JSON.stringify(handed.body)).toBe(200);
  const opened = async () => (await tasks()).filter((id) => !before.includes(id));
  await expect.poll(async () => (await opened()).length, { timeout: hostTimeout(15_000) }).toBe(1);
  return (await opened())[0]!;
}

describe.skipIf(process.platform === "win32")("the owner's own devices on a server with users", () => {
  beforeAll(async () => {
    for (const cli of ["fake-acp-cli.ts", "fake-claude-cli.ts"]) chmodSync(fake(cli), 0o755);
    home = mkdtempSync(join(tmpdir(), "seira-owner-devices-"));
    const data = join(home, ".seira");
    dumps = join(home, "dumps");
    for (const folder of [data, dumps, join(home, ".grok")]) mkdirSync(folder, { recursive: true });
    writeFileSync(join(home, ".grok", "auth.json"), "{}");
    writeFileSync(join(data, "config.json"), JSON.stringify({
      features: { smartSetupChoices: false },
      signIn: { members: [ADA] },
      instances: {
        grok: { driver: "grokAgent", environment: { FAKE_ACP_MODE: "happy", FAKE_ACP_RPC_APPEND_FILE: join(home, "grok-requests.jsonl") }, config: { cli: fake("fake-acp-cli.ts"), fullAuto: false } },
        claude: { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "happy", FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_DUMP_DIR: dumps }, config: { cli: fake("fake-claude-cli.ts") } },
        // Answers once the file is there.
        slow: { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: join(home, "answer-now"), FAKE_CLAUDE_VERSION: "2.1.284", FAKE_CLAUDE_DUMP_DIR: dumps }, config: { cli: fake("fake-claude-cli.ts") } },
      },
    }));
    const registry = new SessionRegistry({ file: join(data, "sessions.json"), emailScopes: () => ["client"] });
    for (const name of devices) {
      const issued = registry.issue({ ...DEVICES[name], scopes: [...DEVICES[name].scopes] });
      tokens[name] = issued.token;
      sessionIds[name] = issued.session.id;
    }
    registry.close();
    await start();
  }, hostTimeout(90_000));
  afterAll(async () => { await stop(); await removeTempDir(home); });

  it("answers the owner's phone on a Grok bot, and the owner's computer in a conversation where that phone wrote", async () => {
    const bot = await makeBot("Phone desk", "grok");
    expect(await say(bot, await openThread(bot, "PHONE"), "hello from my phone", "PHONE")).toEqual(answered);
    const shared = await makeBot("Shared desk", "claude"), threadId = await openThread(shared, "DESK");
    expect(await say(shared, threadId, "one line from my phone", "PHONE")).toEqual(answered);
    expect((await api("PATCH", `/api/bots/${shared.id}/tasks/${threadId}`, { modelSelection: on.grok })).status).toBe(200);
    expect(await say(shared, threadId, "and from my computer again", "DESK")).toEqual(answered);
  }, hostTimeout(90_000));

  it("does the work another bot hands to a Grok bot from the owner's phone, and answers the owner there", async () => {
    const grok = await makeBot("Phone's helper", "grok"), claude = await makeBot("Phone's bot", "claude"), source = await openThread(claude, "PHONE");
    expect(await say(claude, source, "please ask the other bot", "PHONE")).toEqual(answered);
    const prompts = grokPrompts(), work = await handOver(claude, source, grok);
    await expect.poll(grokPrompts, { timeout: hostTimeout(15_000) }).toBe(prompts + 1);
    await idle();
    expect(await say(grok, work, "and what did you find?", "DESK")).toEqual(answered);
  }, hostTimeout(90_000));

  it("answers the owner's phone in a room of a Grok bot, and everyone there once the user has written", async () => {
    const room = await makeRoom(await makeBot("Room desk, Grok", "grok"));
    expect(await sayInRoom(room, "hello from my phone", "PHONE")).toBe("answered");
    const prompts = grokPrompts();
    expect(await sayInRoom(room, "hello from Ada", "ADA")).toBe("answered");
    expect(await sayInRoom(room, "what did she ask?", "DESK")).toBe("answered");
    expect(grokPrompts()).toBe(prompts + 2);
  }, hostTimeout(90_000));

  it("goes on in the owner's conversations, with the bot's skills, after a phone with full access was replaced", async () => {
    const grok = await makeBot("Old phone, Grok", "grok"), claude = await makeBot("Old phone, Claude", "claude");
    const skill = { name: "standup", source: "fixture", enabled: true, description: "Write a standup.", text: "---\nname: standup\ndescription: Write a standup.\n---\n\nSteps.\n" };
    expect((await api("POST", `/api/bots/${claude.id}/skill-template`, skill)).status).toBe(201);
    const onGrok = await openThread(grok, "OLD"), onClaude = await openThread(claude, "OLD");
    expect(await say(grok, onGrok, "hello from the old phone", "OLD")).toEqual(answered);
    expect(await say(claude, onClaude, "hello from the old phone", "OLD")).toEqual(answered);
    expect((await api("DELETE", `/api/auth/sessions/${sessionIds.OLD}`)).status).toBe(200);
    expect((await api("GET", "/api/bots?messages=0", undefined, "OLD")).status).toBe(401);

    expect(await say(grok, onGrok, "hello from the new phone", "NEW")).toEqual(answered);
    expect(await say(claude, onClaude, "/standup NEW-PHONE", "NEW")).toEqual(answered);
    const turn = claudeTurns().find((dump) => JSON.stringify(dump.prompt).includes("NEW-PHONE"));
    expect(turn.systemPrompt, "the bot no longer knows the owner's skill in the owner's conversation").toContain("standup");
    expect(JSON.stringify(turn.prompt), "the command stayed plain text").toContain("The user ran your standup skill");
    const listed = await api("GET", `/api/bots/${claude.id}/skills?view=commands&threadId=${onClaude}`, undefined, "NEW");
    expect(listed.body.commands.map((one: { name: string }) => one.name)).toContain("standup");
    // Nobody can say whose that old phone was, so the turn still works without a shell.
    expect(turn.argv).toContain("--restricted");
  }, hostTimeout(120_000));

  it("lets the bot read its skills and Seira's help for the owner's phone, until a user writes there", async () => {
    const bot = await makeBot("Reading desk", "slow"), threadId = await openThread(bot, "PHONE"), answer = join(home, "answer-now");
    const skill = { name: "shelves", source: "fixture", enabled: true, description: "Count the shelves.", text: "---\nname: shelves\ndescription: Count the shelves.\n---\n\nCount them twice.\n" };
    expect((await api("POST", `/api/bots/${bot.id}/skill-template`, skill)).status).toBe(201);
    /** The running turn's own calls, while its engine waits. */
    const turn = async (line: string, as: Device) => {
      rmSync(answer, { force: true });
      expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text: line }, as)).status).toBe(202);
      await expect.poll(() => turnWith(line), { timeout: hostTimeout(25_000) }).toBeTruthy();
      const dump = turnWith(line), context = toolCallContextFromEnv(dump.mcpConfig.mcpServers.agents.env);
      return { dump, read: (uri: string) => callTool("seira_read", { uri }, context), find: (query: string) => callTool("seira_read", { query }, context) };
    };
    const own = await turn("READING-PHONE", "PHONE");
    expect(own.dump.argv).toContain("--restricted");
    const address = (name: string, text: string) => new RegExp(`skill://${name}/[\\w-]+`).exec(text)![0];
    const bundled = address("whiteboard", own.dump.systemPrompt), uri = address("shelves", (await own.find("count the shelves")).text);
    expect((await own.read(bundled)).text).toContain("name: whiteboard");
    expect((await own.read(uri)).text).toContain("Count them twice.");
    expect((await own.read("help://settings")).isError).not.toBe(true);
    writeFileSync(answer, "");
    await idle();

    const hers = await turn("READING-ADA", "ADA");
    expect(JSON.stringify(hers.dump)).not.toContain("skill://");
    for (const one of [bundled, uri, "help://settings"]) expect(await hers.read(one)).toEqual({ isError: true, text: "Resource unavailable." });
    writeFileSync(answer, "");
    await idle();
  }, hostTimeout(90_000));

  it.each(["DESK", "PHONE"] as const)("lets work handed on from a conversation on %s read no skill once a user wrote there", async (as) => {
    const asking = await makeBot(`Asking for ${as}`, "claude"), helper = await makeBot(`Helper for ${as}`, "slow"), answer = join(home, "answer-now");
    const source = await openThread(asking, as);
    expect(await say(asking, source, `HANDED-${as}`, as)).toEqual(answered);
    rmSync(answer, { force: true });
    const work = await handOver(asking, source, helper), find = () => claudeTurns().find((dump) => dump.mcpConfig?.mcpServers.agents.env.SEIRA_THREAD_ID === work);
    await expect.poll(find, { timeout: hostTimeout(25_000) }).toBeTruthy();
    const context = toolCallContextFromEnv(find().mcpConfig.mcpServers.agents.env), uri = /skill:\/\/whiteboard\/[\w-]+/.exec(find().systemPrompt)![0];
    const read = () => callTool("seira_read", { uri }, context);
    expect((await read()).text).toContain("name: whiteboard");
    const before = await replies(source);
    expect((await api("POST", `/api/bots/${asking.id}/messages`, { threadId: source, text: "a line from Ada" }, "ADA")).status).toBe(202);
    await expect.poll(() => replies(source), { timeout: hostTimeout(25_000) }).toBeGreaterThan(before);
    expect(await read()).toEqual({ isError: true, text: "Resource unavailable." });
    await expect(callTool("seira_read", { query: "draw" }, context)).rejects.toThrow("This conversation can't see this bot's skills.");
    writeFileSync(answer, "");
    await idle();
  }, hostTimeout(90_000));

  it("starts a new engine session when a user joins the owner's conversation, for the old one knows the skills", async () => {
    const bot = await makeBot("Joined desk", "claude"), threadId = await openThread(bot, "DESK");
    const lines = { owner: "JOINED-ONE from my computer", first: "JOINED-TWO from Ada", second: "JOINED-THREE from Ada" };
    expect(await say(bot, threadId, lines.owner, "DESK")).toEqual(answered);
    expect(await say(bot, threadId, lines.first, "ADA")).toEqual(answered);
    expect(await say(bot, threadId, lines.second, "ADA")).toEqual(answered);
    const turns = claudeTurns();
    const [owner, first, second] = Object.values(lines).map((line) => turns.find((turn) => JSON.stringify(turn.prompt).endsWith(`${line}"}}`)));
    const all = (turn: unknown) => JSON.stringify(turn);
    expect(all(owner)).toContain("skill://");
    // A new session, which gets the conversation as it reads and nothing of the skills.
    expect(first.argv).not.toContain("--resume");
    expect(all(first.prompt)).toContain("JOINED-ONE");
    expect(all(first)).not.toContain("skill://");
    // Her next line goes on in that one.
    expect(all(second.prompt)).not.toContain("JOINED-ONE");
  }, hostTimeout(90_000));

  it("shows no skill in a room to the user's turn and the ones after it, nor goes on in a session that knew them", async () => {
    const room = await makeRoom(await makeBot("Room desk, Claude", "claude")), lines = ["ROOM-ONE from my computer", "ROOM-TWO from Ada", "ROOM-THREE from my computer"] as const;
    for (const [at, as] of (["DESK", "ADA", "DESK"] as const).entries()) expect(await sayInRoom(room, lines[at]!, as)).toBe("answered");
    const [first, ...later] = lines.map((line, at) => turnWith(line, lines[at + 1]));
    expect(JSON.stringify(first)).toContain("skill://");
    for (const turn of later) {
      expect(JSON.stringify(turn)).not.toContain("skill://");
      expect(turn.argv).toEqual(expect.arrayContaining(["--restricted", "--disable-slash-commands"]));
      expect(turn.argv).not.toContain("--resume");
    }
  }, hostTimeout(90_000));

  it("works on a todo of the owner's as on any other, until a user changes it: then without skills", async () => {
    const claude = await makeBot("Todo desk", "claude"), grok = await makeBot("Todo desk, Grok", "grok");
    /** A todo made on this device, which Ada adds a note to or not. The answer to starting it now. */
    const work = async (bot: Bot, as: Device, title: string, note?: string) => {
      const { id } = (await api("POST", "/api/todos", { todos: [{ title, botId: bot.id, start: { kind: "at", at: Date.now() + 86_400_000 } }] }, as)).body.todos[0];
      if (note) expect((await api("PATCH", `/api/todos/${id}`, { note }, "ADA")).status).toBe(200);
      const started = await api("POST", `/api/todos/${id}/start`, {});
      await idle();
      return started;
    };
    for (const as of ["DESK", "PHONE"] as const) {
      const own = `TODO-OWN on ${as}`, changed = `TODO-CHANGED on ${as}`;
      expect([(await work(claude, as, own)).status, (await work(claude, as, changed, "Before noon")).status]).toEqual([200, 200]);
      expect([own, changed].map((title) => JSON.stringify(turnWith(title)).includes("skill://")), as).toEqual([true, false]);

      const prompts = grokPrompts();
      expect((await work(grok, as, changed, "Before noon")).status).toBe(200);
      expect((await work(grok, as, own)).status).toBe(200);
      expect(grokPrompts()).toBe(prompts + 2);
    }

    // Ada's own starts by itself.
    const prompts = grokPrompts();
    await api("POST", "/api/todos", { todos: [{ title: "TODO-ADA", botId: grok.id }] }, "ADA");
    await expect.poll(grokPrompts, { timeout: hostTimeout(30_000) }).toBe(prompts + 1);
    await idle();
  }, hostTimeout(120_000));

  it("shows no skill to the run of a user's routine, even when the owner starts it", async () => {
    const bot = await makeBot("Routine desk", "claude");
    for (const [as, words] of [["DESK", "ROUTINE-OWN"], ["ADA", "ROUTINE-ADA"]] as const) {
      const made = await api("POST", "/api/routines", { name: words, botId: bot.id, prompt: words, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } }, as);
      expect(made.status, JSON.stringify(made.body)).toBe(201);
      expect((await api("POST", `/api/routines/${made.body.routine.id}/run`, {})).status).toBe(201);
      await expect.poll(() => turnWith(words), { timeout: hostTimeout(25_000) }).toBeTruthy();
      await idle();
    }
    expect(JSON.stringify(turnWith("ROUTINE-OWN"))).toContain("skill://");
    expect(JSON.stringify(turnWith("ROUTINE-ADA"))).not.toContain("skill://");
  }, hostTimeout(90_000));

  it.each([["DESK", "a line"], ["PHONE", "a line"], ["PHONE", "a routine"]] as const)("starts a turn of its own for a user's line that waited on %s for %s, without skills and in a new session", async (as, work) => {
    const bot = await makeBot(`Waiting desk ${as} ${work}`, "slow"), mark = `WAITED-${as}-${work === "a line" ? "LINE" : "RUN"}`, answer = join(home, "answer-now");
    const send = async (threadId: string, text: string, from: Device) => expect((await api("POST", `/api/bots/${bot.id}/messages`, { threadId, text }, from)).status).toBe(202);
    const running = (words: string) => expect.poll(() => turnWith(words), { timeout: hostTimeout(25_000) }).toBeTruthy();
    let threadId: string;
    rmSync(answer, { force: true });
    if (work === "a line") {
      threadId = await openThread(bot, as);
      await send(threadId, `${mark}-ONE`, as);
    } else {
      // The routine goes on in the conversation of its first run, where the phone writes in between.
      const made = await api("POST", "/api/routines", { name: mark, botId: bot.id, prompt: `${mark}-FIRST`, sameConversation: true, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } });
      const { id } = made.body.routine;
      writeFileSync(answer, "");
      expect((await api("POST", `/api/routines/${id}/run`, {})).status).toBe(201);
      await running(`${mark}-FIRST`);
      await idle();
      threadId = ((await api("GET", "/api/routines")).body.runs as any[]).find((one) => one.routineId === id).threadId;
      expect(await say(bot, threadId, `${mark}-BETWEEN`, as)).toEqual(answered);
      rmSync(answer);
      expect((await api("PATCH", `/api/routines/${id}`, { prompt: `${mark}-ONE` })).status).toBe(200);
      expect((await api("POST", `/api/routines/${id}/run`, {})).status).toBe(201);
    }
    await running(`${mark}-ONE`);
    await send(threadId, `${mark}-TWO from Ada`, "ADA");
    writeFileSync(answer, "");
    await running(`${mark}-TWO`);
    await idle();
    expect(JSON.stringify(turnWith(`${mark}-ONE`, `${mark}-TWO`))).toContain("skill://");
    const hers = turnWith(`${mark}-TWO`);
    expect(JSON.stringify(hers)).not.toContain("skill://");
    expect(hers.argv).toContain("--restricted");
    expect(hers.argv).not.toContain("--resume");
  }, hostTimeout(90_000));

  it("goes on in a user's session after a restart, but not in one where an older version has run a turn since", async () => {
    const bot = await makeBot("Rolled back desk", "claude"), threadId = await openThread(bot, "ADA");
    const said = async (line: string) => {
      expect(await say(bot, threadId, line, "ADA")).toEqual(answered);
      return turnWith(line);
    };
    await said("ROLLBACK-ONE");
    await stop();
    await start();
    expect((await said("ROLLBACK-TWO")).argv).toContain("--resume");
    await stop();
    // An older version goes on in the same session, keeps the fields it does not know and counts its turn.
    const file = join(home, ".seira", "bots.json"), saved = JSON.parse(readFileSync(file, "utf8"));
    saved.find((one: Bot) => one.id === bot.id).tasks.find((task: Bot) => task.threadId === threadId).usage.turns += 1;
    writeFileSync(file, JSON.stringify(saved));
    await start();
    const after = await said("ROLLBACK-THREE");
    expect(after.argv).not.toContain("--resume");
    expect(JSON.stringify(after.prompt)).toContain("ROLLBACK-TWO");
    // And her next line goes on in the new session.
    expect(JSON.stringify((await said("ROLLBACK-FOUR")).prompt)).not.toContain("ROLLBACK-TWO");
  }, hostTimeout(180_000));

  it("works in the bot's own folder for a user as well, without its skills", async () => {
    const bot = await makeBot("Project desk", "claude"), folder = join(home, "project");
    mkdirSync(folder);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { cwd: folder })).status).toBe(200);
    expect(await say(bot, await openThread(bot, "ADA"), "PROJECT-LINE from Ada", "ADA")).toEqual(answered);
    const turn = claudeTurns().find((dump) => JSON.stringify(dump.prompt).includes("PROJECT-LINE"));
    expect(turn.cwd).toBe(realpathSync(folder));
    expect(turn.argv).toEqual(expect.arrayContaining(["--restricted", "--disable-slash-commands"]));
  }, hostTimeout(60_000));

  it("lets such an engine answer the user, and work from a conversation she wrote in that the owner's phone opened", async () => {
    const grok = await makeBot("Users' desk", "grok"), claude = await makeBot("Asking", "claude");
    expect(await say(grok, await openThread(grok, "ADA"), "hello from Ada", "ADA")).toEqual(answered);
    expect(await say(grok, await openThread(grok, "PHONE"), "hello from Ada", "ADA")).toEqual(answered);

    const source = await openThread(claude, "PHONE");
    expect(await say(claude, source, "a line from Ada", "ADA")).toEqual(answered);
    expect(await say(claude, source, "please ask the other bot", "PHONE")).toEqual(answered);
    const prompts = grokPrompts(), work = await handOver(claude, source, grok);
    await expect.poll(grokPrompts, { timeout: hostTimeout(15_000) }).toBe(prompts + 1);
    await idle();
    expect(await say(grok, work, "and what did you find?", "DESK")).toEqual(answered);
  }, hostTimeout(120_000));

  it("shows no skill to a user's words that run in a conversation which names no user", async () => {
    const bot = await makeBot("Ongoing desk", "claude");
    const made = await api("POST", "/api/routines", { name: "Ongoing", botId: bot.id, prompt: "ONGOING-OWN", sameConversation: true, schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() } });
    expect(made.status, JSON.stringify(made.body)).toBe(201);
    const { id } = made.body.routine;
    const run = async (words: string) => {
      expect((await api("POST", `/api/routines/${id}/run`, {})).status).toBe(201);
      await expect.poll(() => turnWith(words), { timeout: hostTimeout(25_000) }).toBeTruthy();
      await idle();
      return ((await api("GET", "/api/routines")).body.runs as any[]).filter((one) => one.routineId === id && one.threadId).map((one) => one.threadId as string);
    };
    const [threadId] = await run("ONGOING-OWN");
    // Not an admin, and not a user either.
    expect(await say(bot, threadId!, "a line from my phone", "PHONE")).toEqual(answered);
    expect((await api("PATCH", `/api/routines/${id}`, { prompt: "ONGOING-ADA" }, "ADA")).status).toBe(200);
    expect(new Set(await run("ONGOING-ADA"))).toEqual(new Set([threadId]));
    expect(JSON.stringify(turnWith("ONGOING-ADA"))).not.toContain("skill://");
  }, hostTimeout(90_000));
});
