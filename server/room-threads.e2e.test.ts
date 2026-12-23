import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, runControlSeira, type VerificationServer } from "../scripts/control-seira.ts";
import type { Message } from "./store.ts";

type Room = { id: string; threadId: string };
let fixture: VerificationServer;
let upstream: Server;
let botId = "";
const prompts: string[] = [];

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
const control = (args: string[]) => runControlSeira([...args, "--url", fixture.info.url]) as Promise<any>;
const messages = async (room: Room) => (await api("GET", `/api/threads/${room.threadId}/messages?limit=200`)).messages as Message[];

beforeAll(async () => {
  upstream = createServer(async (req, res) => {
    const json = (value: unknown) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(value)); };
    if (req.url === "/v1/models") return json({ data: [{ id: "fixture-model" }] });
    if (req.method === "GET") { res.writeHead(404); res.end(); return; }
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    prompts.push(Buffer.concat(chunks).toString("utf8"));
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "I received your message." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const address = upstream.address();
  if (!address || typeof address === "string") throw new Error("fixture provider address missing");
  fixture = await launchVerificationServer();
  await api("PATCH", "/api/config", { openaiCompat: { key: "fixture-room-key", url: `http://127.0.0.1:${address.port}/v1`, model: "fixture-model" } });
  const { bot } = await control(["new-bot", "--name", "Atlas"]);
  await control(["set-model", "--bot", bot.id, "--instance", "openaiCompat", "--model", "fixture-model"]);
  botId = bot.id;
}, 120_000);

afterAll(async () => {
  await fixture?.close();
  upstream?.closeAllConnections();
  if (upstream) await new Promise<void>((resolve) => upstream.close(() => resolve()));
});

/** A line that names the member answers it; a line that does not goes to the room's default responder, and a mention would release a held member. */
async function send(room: Room, text: string, extra: Record<string, unknown> = {}, mention = true) {
  const sent = await api("POST", `/api/groups/${room.id}/messages`, { text: mention ? `@Atlas ${text}` : text, threadId: room.threadId, ...extra });
  expect((await control(["wait", "--channel", room.id, "--timeout", "30"])).status).toBe("settled");
  return sent.message as Message;
}

it("stores which thread a room message belongs to and counts the replies on the root", async () => {
  const room = (await api("POST", "/api/groups", { name: "Thread fixture", memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).group as Room;
  const root = await send(room, "start here.");
  expect(root.threadRootId).toBeUndefined();

  const first = await send(room, "first reply.", { threadRootId: root.id });
  expect(first.threadRootId).toBe(root.id);

  const replyToReply = await send(room, "reply to the reply.", { threadRootId: first.id });
  expect(replyToReply.threadRootId).toBe(root.id);

  const quoted = await send(room, "quoting a reply.", { replyToId: first.id });
  expect(quoted.threadRootId).toBe(root.id);
  expect(quoted.replyToId).toBe(first.id);

  const flat = await send(room, "quoting the root.", { replyToId: root.id });
  expect(flat.threadRootId).toBeUndefined();
  expect(flat.replyToId).toBe(root.id);

  const page = await messages(room);
  // The bot answers a thread message in that thread: 3 person lines and 3 bot lines. The 2 room lines get room answers.
  expect(page.find((message) => message.id === root.id)?.replyCount).toBe(6);
  expect(page.filter((message) => message.role === "user" && message.threadRootId === root.id).map((message) => message.id)).toEqual([first.id, replyToReply.id, quoted.id]);
  expect(page.find((message) => message.id === flat.id)).not.toHaveProperty("replyCount");
  const botText = page.filter((message) => message.role === "bot" && message.kind === "text");
  expect(botText).toHaveLength(5);
  expect(botText.filter((message) => message.threadRootId === root.id)).toHaveLength(3);
  expect(botText.filter((message) => message.threadRootId === undefined)).toHaveLength(2);

  const whole = (await api("GET", `/api/threads/${room.threadId}/messages`)).messages as Message[];
  expect(whole.find((message) => message.id === root.id)?.replyCount).toBe(6);
}, 180_000);

it("takes a file and a picked bot in a thread reply as in a room line, and refuses the same lines", async () => {
  const made = await control(["new-bot", "--name", "Mira"]);
  const miraId = made.bot.id as string;
  await control(["set-model", "--bot", miraId, "--instance", "openaiCompat", "--model", "fixture-model"]);
  const room = (await api("POST", "/api/groups", { name: "Thread files", memberIds: [botId, miraId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).group as Room;
  const root = await send(room, "the parent line.");

  prompts.length = 0;
  const text = '@Mira check this.\n\n<attached-file path="/uploads/plan.pdf" name="plan.pdf" />';
  const reply = await send(room, text, { threadRootId: root.id, mentions: [miraId] }, false);
  expect(reply).toMatchObject({ text, threadRootId: root.id });
  expect(prompts.at(-1)).toContain("/uploads/plan.pdf");
  const answers = (await messages(room)).filter((message) => message.role === "bot" && message.kind === "text" && message.threadRootId === root.id);
  expect(answers.map((message) => message.from?.botId)).toEqual([miraId]);

  const before = (await messages(room)).length;
  for (const bad of [{ text: "" }, { text: "a\0b" }, { text: "hello", mentions: "Mira" }]) {
    const statuses = [];
    for (const place of [{}, { threadRootId: root.id }]) {
      statuses.push((await request("POST", `/api/groups/${room.id}/messages`, { threadId: room.threadId, ...bad, ...place })).status);
    }
    expect(statuses).toEqual([400, 400]);
  }
  expect((await messages(room)).length).toBe(before);
}, 120_000);

it("refuses a thread that is not in this room", async () => {
  const room = (await api("POST", "/api/groups", { name: "Thread refusal", memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).group as Room;
  const refused = await request("POST", `/api/groups/${room.id}/messages`, { text: "@Atlas hello", threadId: room.threadId, threadRootId: "no-such-message" });
  expect(refused.status).toBe(404);
  const wrongType = await request("POST", `/api/groups/${room.id}/messages`, { text: "@Atlas hello", threadId: room.threadId, threadRootId: 7 });
  expect(wrongType.status).toBe(400);
  expect((await messages(room)).filter((message) => message.role === "user")).toEqual([]);
}, 120_000);

it("shows a thread turn the room up to the parent and its thread, and a room turn one summary line for the thread", async () => {
  const room = (await api("POST", "/api/groups", { name: "Thread context", memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).group as Room;
  await send(room, "before the parent.");
  const root = await send(room, "the parent line.");
  await send(room, "room line after the parent.");

  prompts.length = 0;
  await send(room, "first thread reply.", { threadRootId: root.id });
  const inThread = prompts.at(-1) ?? "";
  expect(inThread).toContain("before the parent.");
  expect(inThread).toContain("the parent line.");
  expect(inThread).toContain("first thread reply.");
  expect(inThread).toContain("Thread you answer in, oldest first.");
  expect(inThread).not.toContain("room line after the parent.");
  expect(inThread).not.toContain("Threads in this room, one line");

  prompts.length = 0;
  await send(room, "a new room line.");
  const inRoom = prompts.at(-1) ?? "";
  expect(inRoom).toContain("room line after the parent.");
  expect(inRoom).toContain("a new room line.");
  expect(inRoom).not.toContain(": @Atlas first thread reply.");
  expect(inRoom).toContain("Threads in this room, one line for each thread that has replies.");
  expect(inRoom).toContain("2 replies, latest from");
  expect(inRoom).not.toContain("Thread you answer in, oldest first.");
}, 180_000);

it("brings a held member back with the held lines of the scope it answers, and keeps the other scope's lines for its own turn", async () => {
  const room = (await api("POST", "/api/groups", { name: "Thread holds", memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).group as Room;
  const root = await send(room, "the parent line.");
  expect((await request("POST", `/api/groups/${room.id}/holds`, { botId, held: true })).status).toBe(200);
  await send(room, "room line while held.", {}, false);
  await send(room, "thread line while held.", { threadRootId: root.id }, false);
  expect((await request("POST", `/api/groups/${room.id}/holds`, { botId, held: false })).status).toBe(200);

  prompts.length = 0;
  await send(room, "back in the thread.", { threadRootId: root.id });
  const inThread = prompts.at(-1) ?? "";
  expect(inThread).toContain("While you were held");
  expect(inThread).toContain("thread line while held.");
  expect(inThread).not.toContain("room line while held.");

  prompts.length = 0;
  await send(room, "back in the room.");
  const inRoom = prompts.at(-1) ?? "";
  expect(inRoom).toContain("While you were held");
  expect(inRoom).toContain("room line while held.");
  expect(inRoom).not.toContain("thread line while held.");
}, 180_000);

it("does not show a held thread line's quote of a room line outside the thread", async () => {
  const room = (await api("POST", "/api/groups", { name: "Thread hold quotes", memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).group as Room;
  const root = await send(room, "the parent line.");
  const outside = await send(room, "room words after the parent.");
  expect((await request("POST", `/api/groups/${room.id}/holds`, { botId, held: true })).status).toBe(200);
  await send(room, "thread answer that quotes the room.", { threadRootId: root.id, replyToId: outside.id }, false);
  expect((await request("POST", `/api/groups/${room.id}/holds`, { botId, held: false })).status).toBe(200);

  prompts.length = 0;
  await send(room, "back in the thread.", { threadRootId: root.id });
  const inThread = prompts.at(-1) ?? "";
  expect(inThread).toContain("While you were held");
  expect(inThread).toContain("thread answer that quotes the room.");
  expect(inThread).not.toContain("room words after the parent.");
}, 180_000);

it("keeps a thread reply also sent to the room in its thread, and lets the room's next turn read it", async () => {
  const room = (await api("POST", "/api/groups", { name: "Also to room", memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).group as Room;
  const root = await send(room, "the parent line.");
  const shared = await send(room, "shared thread reply.", { threadRootId: root.id, alsoInRoom: true });
  expect(shared).toMatchObject({ threadRootId: root.id, alsoInRoom: true });
  const quiet = await send(room, "quiet thread reply.", { threadRootId: root.id });
  expect(quiet.alsoInRoom).toBeUndefined();
  const flat = await send(room, "room line asking for a copy.", { alsoInRoom: true });
  expect(flat.alsoInRoom).toBeUndefined();
  expect((await request("POST", `/api/groups/${room.id}/messages`, { text: "@Atlas hi", threadId: room.threadId, threadRootId: root.id, alsoInRoom: "yes" })).status).toBe(400);

  prompts.length = 0;
  await send(room, "a new room line.");
  const inRoom = prompts.at(-1) ?? "";
  expect(inRoom).toContain("shared thread reply.");
  expect(inRoom).not.toContain(": @Atlas quiet thread reply.");
  const page = await messages(room);
  expect(page.find((message) => message.id === root.id)?.replyCount).toBe(4);
}, 180_000);
