// Fake CLIs whose every turn asks to run a command, and an email sign-in list naming one admin and two members whose
// sessions are issued before boot. A member's conversation runs on Codex or Pi here; the ACP one (Grok) refuses members.
import { spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { DecisionRow } from "./decision-log.ts";
import { SessionRegistry } from "./sessions.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { workerPort } from "./testing/worker-port.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const fake = (name: string) => join(SERVER_DIR, "testing", name);
const FAKE_CLI = fake("fake-acp-cli.ts"), FAKE_CODEX = fake("fake-codex-app-server.ts"), FAKE_PI = fake("fake-pi-cli.ts"), FAKE_CLAUDE = fake("fake-claude-cli.ts");
// Below 32768, where Linux starts handing out ephemeral ports (net.ipv4.ip_local_port_range), so an outgoing
// connection elsewhere on the runner never holds this port or the one above it.
const PORT = workerPort(28800, 3_900);
const BASE = `http://127.0.0.1:${PORT}`;
const posixOnly = describe.skipIf(process.platform === "win32");
const BOSS = "boss@example.test";
const ADA = "ada@example.test";
const BOB = "bob@example.test";
const CAPABILITY_KEY = "card-answerers-fixture-capability";

let child: ChildProcess;
let home: string;
let log = "";
const tokens: Record<string, string> = {};
const sessionIds: Record<string, string> = {};

const api = async (method: string, path: string, body?: unknown, as?: string): Promise<{ status: number; body: any }> => {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      ...(body ? { "content-type": "application/json" } : {}),
      ...(as ? { authorization: `Bearer ${tokens[as]}` } : {}),
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
};

async function start(env: NodeJS.ProcessEnv = {}) {
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: home, USERPROFILE: home, SEIRA_PORT: String(PORT), SEIRA_WEBHOOK_PORT: String(PORT + 1),
      SEIRA_TEST_INTERNAL_CAPABILITY_KEY: CAPABILITY_KEY, ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stdout!.on("data", (c) => (log += c));
  child.stderr!.on("data", (c) => (log += c));
  const deadline = Date.now() + 20_000;
  for (;;) {
    try {
      if ((await fetch(`${BASE}/api/health`)).ok) return;
    } catch {
    }
    if (Date.now() > deadline) throw new Error(`server never came up:\n${log}`);
    await new Promise((r) => setTimeout(r, 150));
  }
}

async function waitFor<T>(read: () => Promise<T | null | undefined>, ms = 30_000): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (value) return value;
    if (Date.now() > deadline) return null;
    await new Promise((r) => setTimeout(r, 250));
  }
}

const openCard = (threadId: string) => waitFor(async () => {
  const { body } = await api("GET", `/api/threads/${threadId}/messages`, undefined, BOSS);
  return (body.messages ?? []).find((m: any) => m.kind === "options" && m.card?.requestId && !m.card.answered) ?? null;
});
const settledCard = (threadId: string, requestId: string) => waitFor(async () => {
  const { body } = await api("GET", `/api/threads/${threadId}/messages`, undefined, BOSS);
  return (body.messages ?? []).find((m: any) => m.card?.requestId === requestId && m.card.answeredBy) ?? null;
});
const decision = (requestId: string, kind: DecisionRow["decision"]) => waitFor(async () => {
  const { body } = await api("GET", "/api/decisions", undefined, BOSS);
  return ((body.decisions ?? []) as DecisionRow[]).find((row) => row.requestId === requestId && row.decision === kind) ?? null;
});

/** The unread asks the feed lists for a conversation, as the owner's Inbox reads them. */
const unreadAsks = async (threadId: string): Promise<any[]> =>
  (await api("GET", "/api/notifications", undefined, BOSS)).body.notifications.filter((entry: any) => entry.threadId === threadId && entry.kind === "approval" && !entry.read);

type Engine = "grok" | "codex" | "pi" | "limited";
/** Each engine on its catalog's first model. */
const on = {} as Record<Engine, { instanceId: string; model: string }>;

async function makeBot(name: string, engine: Engine = "codex", settings: Record<string, unknown> = {}) {
  const created = await api("POST", "/api/bots", { name }, BOSS);
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  // On Ask, so the fake engine's permission request becomes a card.
  const patched = await api("PATCH", `/api/bots/${created.body.bot.id}`, { modelSelection: on[engine], approvalMode: "ask", ...settings }, BOSS);
  expect(patched.status, JSON.stringify(patched.body)).toBe(200);
  return created.body.bot as { id: string; threadId: string };
}

async function openThread(bot: { id: string }, title: string, as: string) {
  const task = await api("POST", `/api/bots/${bot.id}/tasks`, { title }, as);
  expect(task.status, JSON.stringify(task.body)).toBe(201);
  return task.body.task.threadId as string;
}

/** How many prompts the engine that refuses members was sent so far. */
const grokPrompts = () => { const file = join(home, "grok-requests.jsonl"); return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter((line) => line.includes('"session/prompt"')).length : 0; };
interface ThreadLine { role: string; kind: string; from?: { name: string }; tool?: { name: string; ok?: boolean } }
const lines = async (threadId: string) => ((await api("GET", `/api/threads/${threadId}/messages`, undefined, BOSS)).body.messages ?? []) as ThreadLine[];
interface ListedBot { id: string; busy: boolean; tasks: Array<{ threadId: string; modelSelection?: { instanceId: string } }> }
const listed = async (bot: { id: string }) => ((await api("GET", "/api/bots?messages=0", undefined, BOSS)).body.bots as ListedBot[]).find((one) => one.id === bot.id)!;
const engineOf = async (bot: { id: string }, threadId: string) => (await listed(bot)).tasks.find((task) => task.threadId === threadId)?.modelSelection?.instanceId;
const REFUSED = "This bot's AI can't hide this server's own skills from users, so it can't answer here. An admin can choose another AI for this bot, such as Claude Code, Codex or an API model.";

async function cardFrom(bot: { id: string }, threadId: string, sender?: string) {
  const sent = await api("POST", `/api/bots/${bot.id}/messages`, { text: "run it", threadId }, sender);
  expect(sent.status, JSON.stringify(sent.body)).toBe(202);
  const card = await openCard(threadId);
  expect(card, `no approval card appeared:\n${log.slice(-2_000)}`).not.toBeNull();
  return card.card.requestId as string;
}

const refusal = /Only the person who started this conversation or sent this request, or a workspace admin/;

posixOnly("who may answer a card on a shared workspace", () => {
  beforeAll(async () => {
    for (const cli of [FAKE_CLI, FAKE_CODEX, FAKE_PI, FAKE_CLAUDE]) chmodSync(cli, 0o755);
    home = mkdtempSync(join(tmpdir(), "seira-card-answerers-"));
    const data = join(home, ".seira");
    mkdirSync(data, { recursive: true });
    mkdirSync(join(home, ".grok"));
    writeFileSync(join(home, ".grok", "auth.json"), "{}"); // signed in, so it can be a backup
    writeFileSync(join(data, "config.json"), JSON.stringify({
      signIn: { admins: [BOSS], members: [ADA, BOB] },
      instances: {
        grok: { driver: "grokAgent", environment: { FAKE_ACP_MODE: "permission", FAKE_ACP_RPC_APPEND_FILE: join(home, "grok-requests.jsonl") }, config: { cli: FAKE_CLI, fullAuto: false } },
        codex: { driver: "codex", environment: { FAKE_CODEX_MODE: "approval" }, config: { cli: FAKE_CODEX } },
        pi: { driver: "piAgent", environment: { FAKE_PI_MODE: "permission", FAKE_PI_DUMP: join(home, "pi-turns.jsonl") }, config: { cli: FAKE_PI, fullAuto: false } },
        limited: { driver: "claudeAgent", environment: { FAKE_CLAUDE_MODE: "usage-limit", FAKE_CLAUDE_VERSION: "2.1.284" }, config: { cli: FAKE_CLAUDE } },
      },
    }));
    const role = (email: string) => (email === BOSS ? ["admin", "client"] as const : ["client"] as const);
    const registry = new SessionRegistry({ file: join(data, "sessions.json"), emailScopes: (email) => [...role(email)] });
    for (const email of [BOSS, ADA, BOB]) {
      const issued = registry.issue({ label: `${email.split("@")[0]}'s laptop`, email, scopes: [...role(email)] });
      tokens[email] = issued.token;
      sessionIds[email] = issued.session.id;
    }
    registry.close(); // a clean close keeps account sessions across the server's boot
    await start();
    expect(await waitFor(async () => {
      const { instances } = (await api("GET", "/api/instances", undefined, BOSS)).body as { instances: Array<{ instanceId: string; models: { default: string } }> };
      for (const { instanceId, models } of instances) on[instanceId as Engine] = { instanceId, model: models.default };
      return [on.grok, on.codex, on.pi, on.limited].every((one) => one?.model);
    }, 15_000), "an engine lists no model").toBe(true);
  }, 60_000);

  afterAll(async () => {
    await waitForExit(child, { signal: "SIGTERM" });
    await removeTempDir(home);
  });

  it("lets the member who sent the request answer it, and no other member", async () => {
    const bot = await makeBot("Requested");
    const requestId = await cardFrom(bot, bot.threadId, ADA);

    for (const [path, body] of [
      [`/api/threads/${bot.threadId}/respond`, { requestId, behavior: "allow" }],
      [`/api/threads/${bot.threadId}/respond`, { requestId, behavior: "deny" }],
      [`/api/bots/${bot.id}/respond`, { requestId, behavior: "allow", threadId: bot.threadId }],
    ] as const) {
      const refused = await api("POST", path, body, BOB);
      expect(refused.status, path).toBe(403);
      expect(refused.body.error).toMatch(refusal);
    }
    expect((await openCard(bot.threadId))?.card.requestId).toBe(requestId);
    await expect.poll(async () => (await unreadAsks(bot.threadId)).map((entry) => entry.requestId), { timeout: 10_000 }).toEqual([requestId]);

    const answered = await api("POST", `/api/threads/${bot.threadId}/respond`, { requestId, behavior: "allow" }, ADA);
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect(answered.body.outcome).not.toBe("unavailable");
    const row = await decision(requestId, "user-approved");
    expect(row?.actor).toEqual({ kind: "session", sessionId: sessionIds[ADA], label: "ada's laptop", email: ADA });
    expect((await settledCard(bot.threadId, requestId))?.card.answeredBy).toEqual({ kind: "session", name: "Ada", person: expect.stringMatching(/^p_/u) });
    await expect.poll(() => unreadAsks(bot.threadId), { timeout: 10_000 }).toEqual([]);
  }, 90_000);

  it("lets a member answer any card on a thread they started", async () => {
    const bot = await makeBot("Started");
    const task = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Bob's thread" }, BOB);
    expect(task.status).toBe(201);
    const threadId = task.body.task.threadId as string;
    expect(JSON.stringify(task.body)).not.toContain("startedBy");
    const room = await api("POST", "/api/groups", { memberIds: [bot.id], name: "Bob's room" }, BOB);
    expect(room.status, JSON.stringify(room.body)).toBe(201);
    const roomTask = await api("POST", `/api/groups/${room.body.group.id}/tasks`, { title: "Bob's room thread" }, BOB);
    expect(roomTask.status, JSON.stringify(roomTask.body)).toBe(201);
    expect(JSON.stringify(roomTask.body)).not.toContain("startedBy");
    expect(JSON.stringify((await api("GET", "/api/bots?messages=0", undefined, BOB)).body)).not.toContain("startedBy");
    const requestId = await cardFrom(bot, threadId, ADA);
    const answered = await api("POST", `/api/bots/${bot.id}/respond`, { requestId, behavior: "deny", threadId }, BOB);
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect((await decision(requestId, "user-denied"))?.actor).toMatchObject({ kind: "session", email: BOB });
  }, 90_000);

  it("follows a thread a bot opened for a member back to that member", async () => {
    const opener = await makeBot("Opener");
    const helper = await makeBot("Helper");
    const source = await cardFrom(opener, opener.threadId, ADA);
    // The opener, mid-way through Ada's request, hands work to a teammate in
    // a fresh thread (the threads route: coordinate_bots with thread "new",
    // an assignment on the job runtime, opened for the same person).
    const minted = await fetch(`${BASE}/api/testing/internal-capability`, {
      method: "POST", headers: { "content-type": "application/json", "x-seira-test-capability": CAPABILITY_KEY },
      body: JSON.stringify({ botId: opener.id, threadId: opener.threadId }),
    });
    expect(minted.status).toBe(201);
    const { token } = await minted.json() as { token: string };
    const opened = await fetch(`${BASE}/api/internal/threads`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ toBotId: helper.id, title: "Helper job", message: "run it" }),
    });
    const openedBody = await opened.json() as { receipts: Array<{ threadId: string; outcome: string }> };
    expect(opened.status, JSON.stringify(openedBody)).toBe(200);
    expect(openedBody.receipts[0]).toMatchObject({ outcome: "queued", threadId: expect.any(String) });
    const helperThreadId = openedBody.receipts[0]!.threadId;
    expect((await api("POST", `/api/threads/${opener.threadId}/respond`, { requestId: source, behavior: "allow" }, ADA)).status).toBe(200);
    const delegated = await openCard(helperThreadId);
    expect(delegated, `the handoff never asked:\n${log.slice(-2_000)}`).not.toBeNull();
    const requestId = delegated.card.requestId as string;
    const refused = await api("POST", `/api/threads/${helperThreadId}/respond`, { requestId, behavior: "allow" }, BOB);
    expect(refused.status).toBe(403);
    expect(refused.body.error).toMatch(refusal);
    expect((await api("POST", `/api/threads/${helperThreadId}/respond`, { requestId, behavior: "allow" }, ADA)).status).toBe(200);
    expect((await decision(requestId, "user-approved"))?.actor).toMatchObject({ kind: "session", email: ADA });
  }, 90_000);

  it("lets only who may answer in a member's chat answer the copy of a run's card there", async () => {
    const bot = await makeBot("Reported");
    const task = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Bob's chat" }, BOB);
    expect(task.status).toBe(201);
    const threadId = task.body.task.threadId as string;
    const routine = await api("POST", "/api/routines", {
      name: "Inbox watch", prompt: "run it", botId: bot.id, enabled: false, resultsThreadId: threadId,
      schedule: { type: "interval", everyMinutes: 60, anchorAt: Date.now() + 3_600_000 },
    }, BOSS);
    expect(routine.status, JSON.stringify(routine.body)).toBe(201);
    expect((await api("POST", `/api/routines/${routine.body.routine.id}/run`, undefined, BOSS)).status).toBe(201);
    const copy = await openCard(threadId);
    expect(copy, `the run's card was never copied into Bob's chat:\n${log.slice(-2_000)}`).toMatchObject({ automation: { name: "Inbox watch" } });
    const requestId = copy.card.requestId as string;
    await expect.poll(async () => (await unreadAsks(threadId)).length, { timeout: 10_000 }).toBe(1);

    for (const [path, body] of [
      [`/api/threads/${threadId}/respond`, { requestId, behavior: "allow" }],
      [`/api/bots/${bot.id}/respond`, { requestId, behavior: "allow", threadId }],
    ] as const) {
      const refused = await api("POST", path, body, ADA);
      expect(refused.status, path).toBe(403);
      expect(refused.body.error).toMatch(refusal);
    }
    const answered = await api("POST", `/api/threads/${threadId}/respond`, { requestId, behavior: "allow" }, BOB);
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect((await decision(requestId, "user-approved"))?.actor).toMatchObject({ kind: "session", email: BOB });
    expect((await settledCard(copy.automation.executionThreadId, requestId))?.card.answeredBy).toEqual({ kind: "session", name: "Bob", person: expect.stringMatching(/^p_/u) });
    await expect.poll(() => unreadAsks(threadId), { timeout: 10_000 }).toEqual([]);
  }, 90_000);

  it("lets any member answer a card that names nobody, as before", async () => {
    const bot = await makeBot("Unnamed");
    const requestId = await cardFrom(bot, bot.threadId);
    const answered = await api("POST", `/api/threads/${bot.threadId}/respond`, { requestId, behavior: "allow" }, BOB);
    expect(answered.status, JSON.stringify(answered.body)).toBe(200);
    expect((await decision(requestId, "user-approved"))?.actor).toMatchObject({ kind: "session", email: BOB });
  }, 90_000);

  it("lets an admin and the owner on this machine answer anyone's card", async () => {
    const bot = await makeBot("Anyone");
    const first = await cardFrom(bot, bot.threadId, ADA);
    expect((await api("POST", `/api/threads/${bot.threadId}/respond`, { requestId: first, behavior: "allow" }, BOSS)).status).toBe(200);
    expect((await decision(first, "user-approved"))?.actor).toMatchObject({ kind: "session", email: BOSS });
    expect((await settledCard(bot.threadId, first))?.card.answeredBy).toEqual({ kind: "session", name: "Boss", person: expect.stringMatching(/^p_/u) });

    const second = await cardFrom(bot, bot.threadId, BOB);
    expect((await api("POST", `/api/threads/${bot.threadId}/respond`, { requestId: second, behavior: "deny" })).status).toBe(200);
    expect((await decision(second, "user-denied"))?.actor).toEqual({ kind: "loopback" });
    expect((await settledCard(bot.threadId, second))?.card.answeredBy).toEqual({ kind: "loopback" });
  }, 90_000);

  it("lets whoever may answer a card undo its receipt, and no member", async () => {
    const bot = await makeBot("Undone");
    // A member's conversation runs without a shell, so its changes to a bot wait on a card and leave no receipt to undo:
    // the receipt comes from a conversation the admin started.
    const task = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Boss's thread" }, BOSS);
    expect(task.status).toBe(201);
    const threadId = task.body.task.threadId as string;
    const minted = await fetch(`${BASE}/api/testing/internal-capability`, {
      method: "POST", headers: { "content-type": "application/json", "x-seira-test-capability": CAPABILITY_KEY },
      body: JSON.stringify({ botId: bot.id, threadId }),
    });
    const { token } = await minted.json() as { token: string };
    const proposed = await fetch(`${BASE}/api/internal/profile-requests`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ fromBotId: bot.id, fromThreadId: threadId, changes: { title: "Scout" }, reason: "asked" }),
    });
    const applied = await proposed.json() as { requestId: string; state: string };
    expect(applied.state, JSON.stringify(applied)).toBe("applied");

    for (const member of [ADA, BOB]) {
      const refused = await api("POST", `/api/threads/${threadId}/undo`, { requestId: applied.requestId }, member);
      expect(refused.status).toBe(403);
      expect(refused.body.error).toMatch(refusal);
    }
    const undone = await api("POST", `/api/threads/${threadId}/undo`, { requestId: applied.requestId }, BOSS);
    expect(undone, JSON.stringify(undone.body)).toMatchObject({ status: 200, body: { ok: true, undone: true } });
    expect((await api("GET", "/api/bots?messages=0", undefined, BOSS)).body.bots.find((candidate: { id: string }) => candidate.id === bot.id).title).toBe("");
  }, 90_000);

  it("refuses a member's turn on an engine that can't hide this server's skills before it starts, and leaves the admin's as it is", async () => {
    const bot = await makeBot("Grok desk", "grok");
    const adas = await openThread(bot, "Ada's thread", ADA);
    const prompts = grokPrompts();
    // Her own conversation, her first line in the admin's, and the admin's line in hers, which she reads the answer to.
    for (const [threadId, sender] of [[adas, ADA], [bot.threadId, ADA], [adas, BOSS]] as const) {
      expect(await api("POST", `/api/bots/${bot.id}/messages`, { text: "run it", threadId }, sender)).toEqual({ status: 409, body: { error: REFUSED, code: "guest_engine" } });
      expect((await lines(threadId)).filter((line) => line.role === "user")).toEqual([]);
    }
    const room = (await api("POST", "/api/groups", { memberIds: [bot.id], name: "Ada's room" }, ADA)).body.group as { id: string; threadId: string };
    expect((await api("PATCH", `/api/groups/${room.id}/setup`, { action: "skip" }, BOSS)).status).toBe(200);
    expect((await api("POST", `/api/groups/${room.id}/messages`, { text: "run it" }, ADA)).status).toBe(202);
    await expect.poll(async () => (await lines(room.threadId)).filter((line) => line.kind === "activity").map((line) => [line.from?.name, line.tool?.name, line.tool?.ok]), { timeout: 15_000 }).toEqual([["Grok desk", `error: ${REFUSED}`, false]]);
    expect(grokPrompts()).toBe(prompts);

    await cardFrom(bot, bot.threadId, BOSS);
    expect(grokPrompts()).toBe(prompts + 1);
  }, 90_000);

  it("tells the member when work their bot hands on meets such an engine, and never prompts it", async () => {
    const opener = await makeBot("Asking"), helper = await makeBot("Grok helper", "grok");
    const source = await cardFrom(opener, opener.threadId, ADA), prompts = grokPrompts();
    const minted = await fetch(`${BASE}/api/testing/internal-capability`, {
      method: "POST", headers: { "content-type": "application/json", "x-seira-test-capability": CAPABILITY_KEY },
      body: JSON.stringify({ botId: opener.id, threadId: opener.threadId }),
    });
    const { token } = await minted.json() as { token: string };
    const opened = await fetch(`${BASE}/api/internal/threads`, {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
      body: JSON.stringify({ toBotId: helper.id, title: "Helper job", message: "run it" }),
    });
    expect(opened.status).toBe(200);
    expect((await api("POST", `/api/threads/${opener.threadId}/respond`, { requestId: source, behavior: "allow" }, ADA)).status).toBe(200);
    await expect.poll(async () => (await lines(opener.threadId)).flatMap((line) => line.tool?.name ?? []), { timeout: 30_000 }).toContain(`Grok helper — failed: ${REFUSED}`);
    expect(grokPrompts()).toBe(prompts);
  }, 90_000);

  it("runs a member's turn on an engine that hides those skills but keeps its shell", async () => {
    const bot = await makeBot("Pi desk", "pi");
    await cardFrom(bot, await openThread(bot, "Bob's thread", BOB), BOB);
    await cardFrom(bot, await openThread(bot, "Boss's thread", BOSS), BOSS);
    // A turn's launch carries Seira's own extension; a look at the model list carries none.
    const turns = readFileSync(join(home, "pi-turns.jsonl"), "utf8").split("\n").filter((line) => line.includes('"-e"'));
    expect(turns.map((line) => line.includes('"--no-skills"'))).toEqual([true, false]);
  }, 90_000);

  it("never moves a member's conversation to such an engine, and moves one that is on it to the bot's own AI", async () => {
    const bot = await makeBot("Moved");
    const threadId = await openThread(bot, "Ada's thread", ADA), path = `/api/bots/${bot.id}/tasks/${threadId}`;
    expect(await api("PATCH", path, { modelSelection: on.grok }, BOSS)).toMatchObject({ status: 409, body: { error: REFUSED } });

    // Always allowed, she may use it, and her conversation goes there; the trust taken back, it goes to the bot's AI.
    const trust = async (trusted: string[]) => expect((await api("PUT", "/api/config", { signIn: { trusted } }, BOSS)).status).toBe(200);
    await trust([ADA]);
    expect((await api("PATCH", path, { modelSelection: on.grok }, BOSS)).status).toBe(200);
    const first = await cardFrom(bot, threadId, ADA), prompts = grokPrompts();
    expect((await api("POST", `/api/threads/${threadId}/respond`, { requestId: first, behavior: "allow" }, ADA)).status).toBe(200);
    await expect.poll(async () => (await listed(bot)).busy, { timeout: 15_000 }).toBe(false);
    await trust([]);
    await cardFrom(bot, threadId, ADA);
    expect(await engineOf(bot, threadId)).toBe("codex");
    expect(grokPrompts()).toBe(prompts);

    // A backup for an AI at its limit: a member's conversation skips it, the admin's takes it.
    const limited = await makeBot("Limited", "limited", { fallback: [on.grok, on.codex] });
    const adas = await openThread(limited, "Ada's thread", ADA), bosses = await openThread(limited, "Boss's thread", BOSS);
    await cardFrom(limited, adas, ADA);
    expect(await engineOf(limited, adas)).toBe("codex");
    expect(grokPrompts()).toBe(prompts);
    await cardFrom(limited, bosses, BOSS);
    expect(await engineOf(limited, bosses)).toBe("grok");
  }, 120_000);

  it("names to an admin the bots that answer no member, those whose engine keeps a shell for one, and the engines a member can't use", async () => {
    await makeBot("Closed desk", "grok");
    await makeBot("Shell desk", "pi");
    await makeBot("Plain desk");
    const plan = await api("GET", "/api/people/plan", undefined, BOSS);
    expect(plan.status).toBe(200);
    expect(plan.body.refusedBots).toContain("Closed desk");
    expect(plan.body.shellBots).toContain("Shell desk");
    for (const name of ["Shell desk", "Plain desk"]) expect(plan.body.refusedBots).not.toContain(name);
    for (const name of ["Closed desk", "Plain desk"]) expect(plan.body.shellBots).not.toContain(name);
    expect((await api("GET", "/api/people/plan", undefined, ADA)).status).toBe(403);
    const { instances } = (await api("GET", "/api/instances", undefined, BOSS)).body as { instances: Array<{ instanceId: string; refusesUsers?: true }> };
    expect(Object.fromEntries(instances.map((one) => [one.instanceId, one.refusesUsers === true]))).toMatchObject({ grok: true, codex: false, pi: false, limited: false });
  }, 30_000);

  it("lets a session-less local service decline but never approve under service trust", async () => {
    const bot = await makeBot("Serviced");
    await waitForExit(child, { signal: "SIGTERM" });
    // As a server without the rule left them: every ask answered above, still unread.
    const feed = new DatabaseSync(join(home, ".seira", "messages.db"));
    const stale = feed.prepare("UPDATE notification_log SET read = 0 WHERE kind = 'approval' RETURNING id").all().map(({ id }) => id);
    feed.close();
    expect(stale.length).toBeGreaterThan(3);
    await start({ SEIRA_LOOPBACK_TRUST: "service" });
    // The restart also takes up the conversation whose turn it cut off, and that one can ask again right away.
    await expect.poll(async () => (await api("GET", "/api/notifications", undefined, BOSS)).body.notifications.filter((entry: any) => stale.includes(entry.id) && !entry.read), { timeout: 10_000 }).toEqual([]);
    expect(log).toContain("local requests: service trust (SEIRA_LOOPBACK_TRUST)");
    const requestId = await cardFrom(bot, bot.threadId, ADA);

    const approve = await api("POST", `/api/threads/${bot.threadId}/respond`, { requestId, behavior: "allow" });
    expect(approve.status).toBe(403);
    expect(approve.body.error).toMatch(/can only decline/);
    expect((await api("POST", `/api/bots/${bot.id}/respond`, { requestId, behavior: "allow" })).status).toBe(403);
    expect((await api("POST", `/api/bots/${bot.id}/always-allow`, { allowKey: "shell:echo" })).status).toBe(403);
    expect((await api("POST", `/api/threads/${bot.threadId}/undo`, { requestId })).status).toBe(403);
    expect((await openCard(bot.threadId))?.card.requestId).toBe(requestId);

    const decline = await api("POST", `/api/threads/${bot.threadId}/respond`, { requestId, behavior: "deny" });
    expect(decline.status, JSON.stringify(decline.body)).toBe(200);
    expect((await decision(requestId, "user-denied"))?.actor).toEqual({ kind: "worker" });
    expect((await settledCard(bot.threadId, requestId))?.card.answeredBy).toEqual({ kind: "worker" });

    // A Slack-shaped request: the worker opens the thread and sends through
    // the guarded route, so no person can be named. Any member may approve it
    // in Seira, as before; nothing waits on an admin.
    const task = await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Slack · C1 · 1.0" });
    expect(task.status, JSON.stringify(task.body)).toBe(201);
    const threadId = task.body.task.threadId as string;
    const page = await api("GET", `/api/threads/${threadId}/messages?limit=0`);
    const guarded = await api("POST", `/api/bots/${bot.id}/messages/guarded`, {
      threadId, text: "run it", sendId: "slackjob_card_answerers_1", expectedActiveLeafId: page.body.activeLeafId ?? null,
    });
    expect(guarded.status, JSON.stringify(guarded.body)).toBe(202);
    const slackCard = await openCard(threadId);
    expect(slackCard).not.toBeNull();
    const approved = await api("POST", `/api/threads/${threadId}/respond`, { requestId: slackCard.card.requestId, behavior: "allow" }, ADA);
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
  }, 90_000);
});
