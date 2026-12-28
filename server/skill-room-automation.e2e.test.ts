import { randomUUID } from "node:crypto";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, beforeEach, expect, it } from "vitest";

import { launchVerificationServer, runControlSeira, type VerificationServer } from "../scripts/control-seira.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { readJsonLines } from "./testing/json-lines.ts";

type Turn = {
  botId: string;
  threadId: string;
  prompt: { message: { content: string | { text?: string }[] } };
};

let fixture: VerificationServer;
let plan: string;
let scout: string;
let scoutThread: string;
let writer: string;
let person: string;
let start: number;
const timeout = hostTimeout(60_000);
const schedule = { type: "daily", time: "09:00" };
const previous = "/review previous-result";

async function api(method: string, path: string, body?: unknown, token?: string) {
  const response = await fetch(fixture.info.url + path, {
    method,
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const value = await response.json() as Record<string, any>;
  expect(response.ok, `${method} ${path}: ${JSON.stringify(value).slice(0, 400)}`).toBe(true);
  return value;
}

beforeAll(async () => {
  fixture = await launchVerificationServer({}, undefined, undefined, undefined, undefined, { scripted: true });
  plan = join(fixture.info.dataDir, "room-plan.json");
  const pairing = await api("POST", "/api/auth/pairing", { label: "Test client", scopes: ["client"] });
  person = (await api("POST", "/api/auth/pair", { code: pairing.code, label: "Test client" })).token;
  const { bot } = await api("POST", "/api/bots", { name: "Scout" });
  scout = bot.id;
  scoutThread = bot.threadId;
  writer = (await api("POST", "/api/bots", { name: "Writer" })).bot.id;
  for (const botId of [scout, writer]) {
    for (const name of ["standup", "review"]) {
      const description = `Write a ${name}.`;
      await api("POST", `/api/bots/${botId}/skill-template`, {
        name, source: "fixture", enabled: true, description,
        text: `---\nname: ${name}\ndescription: ${description}\n---\n\nSummarize {input}.\n`,
      });
    }
  }
}, timeout);

afterAll(async () => { await fixture?.close(); });

beforeEach(() => {
  writeFileSync(plan, JSON.stringify({ [scout]: { reply: previous }, [writer]: { reply: "Finished writing" } }));
  start = readJsonLines(`${plan}.evidence.jsonl`).length;
});

function turns() {
  return readJsonLines<Turn>(`${plan}.evidence.jsonl`).slice(start).map(({ botId, threadId, prompt }) => {
    const content = prompt.message.content;
    const text = typeof content === "string" ? content : content.map((block) => block.text ?? "").join("\n");
    return { botId, threadId, text };
  });
}

function expectStandup(text: string) {
  expect(text.match(/The user ran/g)).toHaveLength(1);
  expect(text).toMatch(/The user ran your standup skill with \/standup\. Read "[^"]*SKILL\.md"/);
}

async function room() {
  const { group } = await api("POST", "/api/groups", {
    name: `Planning ${randomUUID().slice(0, 8)}`, memberIds: [scout, writer],
    setup: { bulletin: "", defaultResponder: { kind: "member", botId: scout } },
  });
  const send = async (text: string, replyToId?: string) => {
    const { message } = await api("POST", `/api/groups/${group.id}/messages`, {
      text, threadId: group.threadId, sendId: randomUUID(), replyToId,
    }, person);
    const result = await runControlSeira(["wait", "--channel", group.id, "--timeout", "30", "--url", fixture.info.url]);
    expect(result).toMatchObject({ status: "settled" });
    return message.id as string;
  };
  return { id: group.id as string, threadId: group.threadId as string, send };
}

it("expands a room command just for the one addressed bot, never again from a quote or transcript replay", async () => {
  const channel = await room();
  const original = await channel.send("/standup @Scout room-original");
  await channel.send("@Writer quote-only", original);
  await channel.send("@Scout replay-only");
  const received = turns();
  expect(received.map((turn) => [turn.botId, turn.threadId])).toEqual([
    [scout, channel.threadId], [writer, channel.threadId], [scout, channel.threadId],
  ]);
  expectStandup(received[0]!.text);
  expect(received[1]!.text).toContain("/standup @Scout room-original");
  expect(received[1]!.text).toContain("quote-only");
  expect(received[2]!.text).toContain("replay-only");
  for (const turn of received.slice(1)) expect(turn.text).not.toContain("The user ran");
}, timeout);

it("honors an explicit skill after a paired person's room mention", async () => {
  const channel = await room();
  await channel.send("@Writer please /standup for this room");
  const received = turns();
  expect(received.map((turn) => turn.botId)).toEqual([writer]);
  expectStandup(received[0]!.text);
}, timeout);

it("does not execute a room command for multiple addressees", async () => {
  const channel = await room();
  await channel.send("/standup @Scout @Writer compare results");
  const received = turns();
  expect(received.map((turn) => turn.botId).sort()).toEqual([scout, writer].sort());
  for (const turn of received) expect(turn.text).not.toContain("The user ran");
}, timeout);

it("runs a skill inside /document for the one addressed bot, and gives /document to one of several without asking which", async () => {
  const channel = await room();
  await channel.send("/document /standup room-brief");
  await channel.send("/document @Scout @Writer launch-plan");
  const [alone, ...several] = turns();
  expectStandup(alone!.text);
  expect(alone!.text).toContain("The person used /document for this request: The user ran your standup skill with /standup.");
  expect(alone!.text.match(/Create one document/g)).toHaveLength(1);
  expect(several.map((turn) => turn.botId).sort()).toEqual([scout, writer].sort());
  expect(several.filter((turn) => turn.text.includes("Create one document"))).toHaveLength(1);
  for (const turn of several) expect(turn.text).not.toContain("name one bot");
}, timeout);

it("runs a room command only on the first of two passes when skill authoring is off", async () => {
  const channel = await room();
  const { features } = await api("GET", "/api/config");
  await api("PATCH", "/api/config", { features: { skillAuthoring: false } });
  try {
    await api("PATCH", `/api/groups/${channel.id}`, { turnsPerMember: 2 });
    await channel.send("/standup @Scout prepare two drafts");
    const received = turns();
    expect(received.map((turn) => turn.botId)).toEqual([scout, scout]);
    expectStandup(received[0]!.text);
    expect(received[1]!.text).not.toContain("The user ran");
  } finally {
    await api("PATCH", "/api/config", { features: { skillAuthoring: features.skillAuthoring } });
  }
}, timeout);

it.each(["direct", "room"])("keeps a %s skill queued for one planned turn instead of steering it as plain text", async (target) => {
  const channel = target === "room" ? await room() : undefined;
  const threadId = channel?.threadId ?? scoutThread;
  const path = channel ? `/api/groups/${channel.id}` : `/api/bots/${scout}`;
  const gateFile = `${plan}.${target}.gate`;
  const readyFile = `${plan}.${target}.ready`;
  writeFileSync(plan, JSON.stringify({ [scout]: { reply: "Done", gateFile, readyFile, echoSteered: true } }));
  const send = (text: string) => api("POST", `${path}/messages`, { text, sendId: randomUUID(), threadId, followUp: "queue" }, person);
  const steer = (id: string) => api("POST", `${path}/queue/${id}/steer`, { threadId }, person);
  const command = channel ? "@Scout please /standup queued-report" : "/standup queued-report";
  try {
    await send("Start the draft");
    await expect.poll(() => existsSync(readyFile), { timeout: hostTimeout(20_000) }).toBe(true);
    const plain = await send("Mention `/standup` in the docs at notes/report.");
    expect(await steer(plain.queueId)).toMatchObject({ steered: true, queueIds: [plain.queueId] });
    const queued = await send(command);
    expect(await steer(queued.queueId)).toMatchObject({ queued: true, threadId });
  } finally {
    writeFileSync(gateFile, "finish");
  }
  const destination = channel ? ["--channel", channel.id] : ["--bot", scout, "--task", threadId];
  const result = await runControlSeira(["wait", ...destination, "--timeout", "30", "--url", fixture.info.url]);
  expect(result).toMatchObject({ status: "settled" });
  const received = turns();
  expect(received.map((turn) => [turn.botId, turn.threadId])).toEqual([[scout, threadId], [scout, threadId]]);
  expect(received[0]!.text).not.toContain("queued-report");
  expectStandup(received[1]!.text);
  const { messages } = await api("GET", `/api/threads/${threadId}/messages?limit=50`);
  const submitted = messages.filter((message: { text?: string }) => message.text === command);
  expect(submitted).toHaveLength(1);
  expect(submitted[0].steered).not.toBe(true);
}, timeout);

it("treats a slash in a room handoff as another bot's words", async () => {
  const channel = await room();
  writeFileSync(plan, JSON.stringify({
    [scout]: { steps: [{ arguments: { bot_ids: [writer], message: "/review handoff-only" } }], reply: "Assigned", resumeReply: "Reviewed" },
    [writer]: { reply: "Done" },
  }));
  await channel.send("/standup @Scout assign the follow-up");
  const received = turns();
  const delegated = received.find((turn) => turn.botId === writer);
  expect(delegated?.text).toContain("/review handoff-only");
  expect(delegated!.text).not.toContain("The user ran");
  expect(received.filter((turn) => turn.text.includes("The user ran")).map((turn) => turn.botId)).toEqual([scout]);
}, timeout);

it.each([
  ["by its address", null, "skill://whiteboard/"],
  ["as its text, to a bot that may not read one", { deny: ["mcp:agents:seira_read"] }, '<seira-skill id="whiteboard"'],
])("gives the app's own skill to every bot that answers in a room, also one handed the work: %s", async (_how, toolScope, given) => {
  for (const id of [scout, writer]) await api("PATCH", `/api/bots/${id}`, { toolScope });
  try {
    const channel = await room();
    const received = () => readJsonLines<{ botId: string; system: string; evidence: unknown[] }>(`${plan}.evidence.jsonl`).slice(start).filter((turn) => turn.botId === writer);
    await channel.send("@Scout @Writer draw a whiteboard of the launch");
    writeFileSync(plan, JSON.stringify({
      [scout]: { steps: [{ arguments: { bot_ids: [writer], message: "Draw the whiteboard" } }], reply: "Assigned", resumeReply: "Checked" },
      [writer]: { steps: toolScope ? [] : [{ tool: "seira_read", arguments: { query: "whiteboard" } }], reply: "Drawn" },
    }));
    await channel.send("@Scout hand on the drawing");
    expect(received().map((turn) => turn.system.includes(given))).toEqual([true, true]);
    if (!toolScope) expect(JSON.stringify(received().at(-1)!.evidence)).toContain("skill://whiteboard/");
  } finally {
    for (const id of [scout, writer]) await api("PATCH", `/api/bots/${id}`, { toolScope: null });
  }
}, timeout);

async function completed(target: { id: string } | { routineId: string }) {
  let result: { status: string; error?: string } | undefined;
  await expect.poll(async () => {
    const { runs } = await api("GET", "/api/routines");
    result = runs.find((item: { id: string; routineId: string }) =>
      "id" in target ? item.id === target.id : item.routineId === target.routineId);
    return result && !["queued", "running"].includes(result.status);
  }, { timeout: hostTimeout(25_000) }).toBe(true);
  expect(result?.status, result?.error).toBe("completed");
}

async function runNow(id: string) {
  const { run } = await api("POST", `/api/routines/${id}/run`);
  await completed({ id: run.id });
}

it("runs the configured leading command once on each manual run, not a later slash or the carried report", async () => {
  const { routine } = await api("POST", "/api/routines", {
    name: "Daily handover", botId: scout, schedule, enabled: false, continuity: true,
    prompt: "/standup routine-request\n/review later-instruction",
  });
  await runNow(routine.id);
  await runNow(routine.id);
  const received = turns();
  expect(received.map((turn) => turn.botId)).toEqual([scout, scout]);
  for (const { text } of received) {
    expectStandup(text);
    expect(text).toContain(`Trigger id: ${routine.id}`);
    expect(text).toContain("routine-request\n/review later-instruction");
  }
  expect(received[0]!.text).not.toContain("<previous-run");
  expect(received[1]!.text).toContain("<previous-run");
  expect(received[1]!.text).toContain(previous);
}, timeout);

it("expands a scheduled command once while preserving the scheduler's header", async () => {
  const { routine } = await api("POST", "/api/routines", {
    name: "Upcoming report", botId: writer, prompt: "/standup scheduled-request",
    schedule: { type: "once", at: Date.now() + 2_000 },
  });
  await completed({ routineId: routine.id });
  const received = turns();
  expect(received.map((turn) => turn.botId)).toEqual([writer]);
  expectStandup(received[0]!.text);
  expect(received[0]!.text).toContain("Scheduled routine");
  expect(received[0]!.text).toContain("scheduled-request");
}, timeout);

it.each(["direct", "room"])("expands trusted %s workflow steps once without running previous-step output", async (target) => {
  const position = { x: 0, y: 0 };
  const { workflow } = await api("POST", "/api/workflows", {
    name: `Handover ${target}`,
    steps: [
      { id: "first", kind: "bot", botId: scout, instruction: "/standup gather findings", position },
      { id: "last", kind: "bot", botId: writer, instruction: "/standup summarize findings", position },
    ],
    connections: [{ id: "next", from: "first", to: "last" }],
  });
  const { routine } = await api("POST", "/api/routines", {
    name: `Write report ${target}`, botId: scout, schedule, enabled: false, prompt: "unused", workflowId: workflow.id,
    ...(target === "room" ? { target: "room-goal", groupId: (await room()).id } : {}),
  });
  await runNow(routine.id);
  const received = turns();
  expect(received.map((turn) => turn.botId)).toEqual([scout, writer]);
  expect(received[0]!.threadId === received[1]!.threadId).toBe(target === "room");
  for (const turn of received) expectStandup(turn.text);
  expect(received[0]!.text).toContain("gather findings");
  expect(received[1]!.text).toContain("summarize findings");
  expect(received[1]!.text).toContain("<previous-step");
  expect(received[1]!.text).toContain(previous);
}, timeout);

it.each(["direct", "room"])("runs the bot's own skill in a %s workflow step when one of the app's has the same name", async (target) => {
  const name = "presentations", path = `/api/bots/${scout}/skills/${name}`;
  await api("POST", `/api/bots/${scout}/skill-template`, {
    name, source: "fixture", enabled: true, description: "Our own slides.", text: `---\nname: ${name}\ndescription: Our own slides.\n---\n\nOur own steps.\n`,
  });
  try {
    const { workflow } = await api("POST", "/api/workflows", {
      name: `Weekly slides ${target}`, steps: [{ id: "only", kind: "bot", botId: scout, instruction: `/${name} of the week`, position: { x: 0, y: 0 } }], connections: [],
    });
    const { routine } = await api("POST", "/api/routines", {
      name: `Weekly slides ${target}`, botId: scout, schedule, enabled: false, prompt: "unused", workflowId: workflow.id,
      ...(target === "room" ? { target: "room-goal", groupId: (await room()).id } : {}),
    });
    await runNow(routine.id);
    const [{ botId, text }] = turns() as [ReturnType<typeof turns>[number]];
    expect(botId).toBe(scout);
    expect(text).toMatch(/The user ran your presentations skill with \/presentations\. Read "[^"]*SKILL\.md"/);
    expect(text).not.toContain("Ask the user whether");
  } finally {
    await api("DELETE", path);
  }
}, timeout);

it("runs only the webhook owner's configured command, never the payload task or a post-only delivery", async () => {
  for (const [name, prompt, delivery] of [
    ["Configured", "/standup webhook-instruction", "run"], ["Payload", "", "run"], ["Post", "", "post"],
  ] as const) {
    const { credential } = await api("POST", "/api/webhooks", {
      name, botId: scout, prompt, ...(delivery === "post" ? { delivery } : {}),
    });
    const response = await fetch(credential.url, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ task: "/review webhook-payload", text: "/review posted-text" }),
    });
    expect(response.status).toBe(202);
    const receipt = await response.json() as { runId?: string };
    if (delivery === "post") expect(receipt.runId).toBeUndefined();
    else await completed({ id: receipt.runId! });
  }
  const received = turns();
  expect(received.map((turn) => turn.botId)).toEqual([scout, scout]);
  expectStandup(received[0]!.text);
  expect(received[0]!.text).toContain("webhook-instruction");
  for (const turn of received) expect(turn.text).toContain("/review webhook-payload");
  expect(received[1]!.text).not.toContain("The user ran");
}, timeout);

it("keeps webhook input and AI checks inert while dispatching the downstream workflow command", async () => {
  writeFileSync(plan, JSON.stringify({ [scout]: { reply: "yes" }, [writer]: { reply: "Ready" } }));
  const position = { x: 0, y: 0 };
  const { workflow } = await api("POST", "/api/workflows", {
    name: "Check incoming report",
    steps: [
      { id: "data", kind: "input", botId: scout, position },
      { id: "check", kind: "check", question: "/review is this important?", position },
      { id: "write", kind: "bot", botId: writer, instruction: "/standup write the report", position },
    ],
    connections: [
      { id: "first", from: "data", to: "check" },
      { id: "second", from: "check", to: "write", branch: "yes" },
    ],
  });
  const { credential } = await api("POST", "/api/webhooks", { name: "Incoming", workflowId: workflow.id, botId: scout });
  const response = await fetch(credential.url, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ task: "/review from-input" }),
  });
  expect(response.status).toBe(202);
  await completed({ id: (await response.json() as { runId: string }).runId });
  const received = turns();
  expect(received.map((turn) => turn.botId)).toEqual([scout, writer]);
  expect(received[0]!.text).toContain("/review is this important?");
  expect(received[0]!.text).toContain("/review from-input");
  expect(received[0]!.text).not.toContain("The user ran");
  expectStandup(received[1]!.text);
}, timeout);
