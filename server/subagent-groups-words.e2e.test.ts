// The person writes to a helper task that runs, and follows up on one that is done, on a whole server with the scripted
// engine: only the person who approved can, and nothing of a follow-up runs before its own approval.
import { randomUUID } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";

import { launchVerificationServer, runControlSeira, type VerificationServer } from "../scripts/control-seira.ts";
import type { SubagentGroupFollowUpAnswer, SubagentGroupView } from "../shared/subagent-group.ts";
import { hostTimeout } from "./testing/host-timeout.ts";

const CAPABILITY_KEY = "subagent-words-fixture-capability", MODEL = "claude-sonnet-5";
const tasks = [{ id: "read", title: "Read the notes", instructions: "WORDS-READ", job: "research", models: [{ provider: "claude", model: MODEL }] }];
let fixture: VerificationServer, tablet = "", token = "";
let bot: { id: string; activeTaskId: string };

const file = (name: string) => join(fixture.info.dataDir, name);
const ask = async (method: string, path: string, body?: unknown, bearer?: string): Promise<{ status: number; body: any }> => {
  const response = await fetch(fixture.info.url + path, {
    method, headers: { "content-type": "application/json", origin: fixture.info.url, ...(bearer ? { authorization: `Bearer ${bearer}` } : {}) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json().catch(() => null) };
};
const poll = <T>(read: () => T | Promise<T>) => expect.poll(read, { timeout: hostTimeout(20_000), interval: 100 });
const cards = async () => ((await ask("GET", `/api/threads/${bot.activeTaskId}/messages?limit=200`)).body.messages as Array<{ id: string; subagentGroup?: { id: string } }>).filter((line) => line.subagentGroup);
const view = async (id: string, bearer?: string) => (await ask("GET", `/api/subagent-groups/${id}`, undefined, bearer)).body as SubagentGroupView;

beforeAll(async () => {
  fixture = await launchVerificationServer({ ...process.env, SEIRA_TEST_INTERNAL_CAPABILITY_KEY: CAPABILITY_KEY, FAKE_CLAUDE_VERSION: "2.1.400", FAKE_CLAUDE_AUTH_EMAIL: "ada@example.test" }, undefined, undefined, undefined, undefined, { scripted: true });
  bot = (await runControlSeira(["new-bot", "--name", "Scout", "--url", fixture.info.url]) as { bot: typeof bot }).bot;
  writeFileSync(file("room-plan.json"), JSON.stringify({ [bot.id]: { script: [{ key: "PROPOSE", repeat: true, match: ["WORDS-JOB"], steps: [{ tool: "propose_helpers", arguments: { tasks } }], reply: "Approve them to start." }] } }));
  writeFileSync(file("room-plan.json.gates.json"), JSON.stringify([{ promptIncludes: "WORDS-READ", gateFile: file("release") }]));
  const { code } = (await ask("POST", "/api/auth/pairing", { scopes: ["client"] })).body as { code: string };
  tablet = ((await ask("POST", "/api/auth/pair", { code })).body as { token: string }).token;
  token = ((await (await fetch(`${fixture.info.url}/api/testing/internal-capability`, { method: "POST", headers: { "content-type": "application/json", "x-seira-test-capability": CAPABILITY_KEY }, body: JSON.stringify({ botId: bot.id, threadId: bot.activeTaskId }) })).json()) as { token: string }).token;
  expect((await ask("PUT", "/api/subagent-groups/models", { models: [{ instanceId: "claude", model: MODEL }] })).status).toBe(200);
}, hostTimeout(120_000));
afterAll(async () => { await fixture?.close(); });

it("takes the approver's message into the running task, and makes a plan of the follow-up that waits for them", async () => {
  expect((await ask("POST", `/api/bots/${bot.id}/messages`, { text: "WORDS-JOB", threadId: bot.activeTaskId, sendId: randomUUID() })).status).toBe(202);
  await poll(async () => (await cards()).length).toBe(1);
  const group = await view((await cards())[0]!.subagentGroup!.id), at = `/api/subagent-groups/${group.id}`;
  const words = { taskId: "read", text: "Only page one." };
  expect(await ask("POST", `${at}/message`, words), "nothing was approved").toMatchObject({ status: 403 });
  expect((await ask("POST", `${at}/approve`, { digest: group.digest })).status).toBe(200);
  for (const path of ["message", "follow-up"]) for (const [bearer, who] of [[token, "the bot's own token"], [tablet, "another person"]] as const) expect((await ask("POST", `${at}/${path}`, words, bearer)).status, `${path}: ${who}`).toBe(403);
  expect(await view(group.id)).toMatchObject({ may: { message: true }, tasks: [{ takesMessages: true }] });
  expect((await view(group.id, tablet)).may).toEqual({ approve: false, stop: false, changes: false });

  // The turn of the helper starts some time after the approval.
  await poll(async () => (await ask("POST", `${at}/message`, words)).status).toBe(200);
  expect((await view(group.id)).tasks[0]).toMatchObject({ status: "running", messages: ["Only page one."] });
  expect(await ask("POST", `${at}/follow-up`, words)).toMatchObject({ status: 409, body: { reason: "not_done" } });
  writeFileSync(file("release"), "");
  await poll(async () => (await view(group.id)).phase).toBe("done");
  expect(await ask("POST", `${at}/message`, words)).toMatchObject({ status: 409, body: { reason: "ended" } });

  expect(await ask("POST", `${at}/follow-up`, { ...words, access: "read" })).toMatchObject({ status: 409, body: { reason: "more_access" } });
  expect((await ask("POST", `${at}/follow-up`, { ...words, models: [{ model: "claude-opus-5-5" }] })).status).toBe(400);
  expect((await ask("POST", `${at}/follow-up`, words, tablet)).status).toBe(403);
  expect((await cards()).length, "no plan came of these").toBe(1);
  const made = await ask("POST", `${at}/follow-up`, { taskId: "read", text: "/model Now page two." });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  const { followUp } = made.body as SubagentGroupFollowUpAnswer, next = await view(followUp.groupId);
  expect((await cards()).at(-1)).toMatchObject({ id: followUp.messageId, subagentGroup: { id: followUp.groupId, phase: "proposed" } });
  expect(next).toMatchObject({ phase: "proposed", limits: { group: 1 }, may: { approve: true }, tasks: [{ status: "queued", access: "none", selection: group.tasks[0]!.selection, instructions: "/model Now page two.", earlier: [{ instructions: "WORDS-READ", messages: ["Only page one."] }] }] });
  expect(await ask("POST", `${at}/follow-up`, words)).toMatchObject({ status: 409, body: { reason: "plan_waits" } });
  expect(await ask("POST", `/api/subagent-groups/${next.id}/approve`, { digest: group.digest })).toMatchObject({ status: 409, body: { reason: "plan_changed" } });
  expect((await ask("POST", `/api/subagent-groups/${next.id}/approve`, { digest: next.digest })).status).toBe(200);
  await poll(async () => (await view(next.id)).phase).toBe("done");
  expect((await view(next.id)).tasks[0]!.text).toContain("The person who approved this task writes:\n\n/model Now page two.");
}, hostTimeout(120_000));
