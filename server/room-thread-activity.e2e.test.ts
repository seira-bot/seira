import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, runControlSeira, type VerificationServer } from "../scripts/control-seira.ts";
import type { Message } from "./store.ts";

const gates = mkdtempSync(join(tmpdir(), "seira-room-thread-activity-"));
const gate = join(gates, "finish");
let fixture: VerificationServer;
let room: { id: string; threadId: string };

const request = (method: string, path: string, body?: unknown) => fetch(fixture.info.url + path, {
  method, headers: { "content-type": "application/json", origin: fixture.info.url },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }),
});
const api = async (method: string, path: string, body?: unknown) => {
  const response = await request(method, path, body);
  const result = await response.json() as Record<string, any>;
  expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
  return result;
};
const post = (text: string, extra: Record<string, unknown> = {}) => api("POST", `/api/groups/${room.id}/messages`, { text, threadId: room.threadId, ...extra });
const settled = async () => expect((await runControlSeira(["wait", "--channel", room.id, "--timeout", "30", "--url", fixture.info.url]) as any).status).toBe("settled");
const messages = async () => (await api("GET", `/api/threads/${room.threadId}/messages?limit=200`)).messages as Message[];

beforeAll(async () => {
  writeFileSync(gate, "");
  fixture = await launchVerificationServer({
    ...process.env, FAKE_CLAUDE_MODE: "slow", FAKE_CLAUDE_SLOW_FINISH_GATE: gate,
    FAKE_CLAUDE_TOOL_CALLS: JSON.stringify([{ name: "Bash", input: { command: "ls" }, ok: true }]),
  });
  const { bot } = await runControlSeira(["new-bot", "--name", "Atlas", "--url", fixture.info.url]) as any;
  room = (await api("POST", "/api/groups", { name: "Thread work", memberIds: [bot.id], setup: { bulletin: "", defaultResponder: { kind: "member", botId: bot.id } } })).group;
}, 120_000);
afterAll(async () => {
  await fixture?.close();
  rmSync(gates, { recursive: true, force: true });
});

it("keeps the tool steps and the digest of a thread turn in its thread, and those of a room turn in the room", async () => {
  const root = (await post("Start here.")).message as Message;
  await settled();
  const reply = (await post("Check again.", { threadRootId: root.id })).message as Message;
  await settled();
  await expect.poll(async () => (await messages()).filter((message) => message.kind === "digest").length, { timeout: 10_000 }).toBe(2);

  const page = await messages();
  const work = page.filter((message) => message.kind === "activity" || message.kind === "digest");
  const asked = page.findIndex((message) => message.id === reply.id);
  const before = work.filter((message) => page.indexOf(message) < asked), after = work.filter((message) => page.indexOf(message) > asked);
  expect(new Set(after.map((message) => message.kind))).toEqual(new Set(["activity", "digest"]));
  expect(after.every((message) => message.threadRootId === root.id)).toBe(true);
  expect(before.length).toBeGreaterThan(0);
  expect(before.every((message) => message.threadRootId === undefined)).toBe(true);
  const spoken = page.filter((message) => message.threadRootId === root.id && message.kind === "text");
  expect(page.find((message) => message.id === root.id)?.replyCount).toBe(spoken.length);
}, 90_000);

it("refuses a resend with another choice for the room, and keeps the choice when a waiting reply is steered in", async () => {
  const root = (await messages())[0]!;
  const sendId = "thread_send_0123456789";
  rmSync(gate);
  await post("Take your time.", { threadRootId: root.id });
  const reply = { text: "One more thing.", threadId: room.threadId, threadRootId: root.id, sendId };
  const queued = await post(reply.text, { ...reply, alsoInRoom: true });
  expect(queued.queued).toBe(true);
  expect((await request("POST", `/api/groups/${room.id}/messages`, reply)).status).toBe(409);
  expect((await post(reply.text, { ...reply, alsoInRoom: true })).queueId).toBe(queued.queueId);

  // The engine takes a steer only once its turn runs; until then the line stays queued.
  let steer: Record<string, any> = {};
  await expect.poll(async () => {
    steer = await api("POST", `/api/groups/${room.id}/queue/${queued.queueId}/steer`, { threadId: room.threadId });
    return steer.steered;
  }, { timeout: 15_000, interval: 250 }).toBe(true);
  expect(steer.messages[0]).toMatchObject({ text: reply.text, threadRootId: root.id, alsoInRoom: true });
  writeFileSync(gate, "");
  await settled();
  expect((await request("POST", `/api/groups/${room.id}/messages`, reply)).status).toBe(409);
}, 90_000);
