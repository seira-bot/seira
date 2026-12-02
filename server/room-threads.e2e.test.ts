import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, expect, it } from "vitest";
import { launchVerificationServer, runControlSeira, type VerificationServer } from "../scripts/control-seira.ts";
import type { Message } from "./store.ts";

type Room = { id: string; threadId: string };
let fixture: VerificationServer;
let upstream: Server;
let botId = "";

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
    for await (const _chunk of req) { /* the fixture answers every request alike */ }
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

async function send(room: Room, text: string, extra: Record<string, unknown> = {}) {
  const sent = await api("POST", `/api/groups/${room.id}/messages`, { text: `@Atlas ${text}`, threadId: room.threadId, ...extra });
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
  expect(page.find((message) => message.id === root.id)?.replyCount).toBe(3);
  expect(page.filter((message) => message.threadRootId === root.id).map((message) => message.id)).toEqual([first.id, replyToReply.id, quoted.id]);
  expect(page.find((message) => message.id === flat.id)).not.toHaveProperty("replyCount");
  expect(page.filter((message) => message.role === "bot").every((message) => message.threadRootId === undefined)).toBe(true);

  const whole = (await api("GET", `/api/threads/${room.threadId}/messages`)).messages as Message[];
  expect(whole.find((message) => message.id === root.id)?.replyCount).toBe(3);
}, 180_000);

it("refuses a thread that is not in this room", async () => {
  const room = (await api("POST", "/api/groups", { name: "Thread refusal", memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "member", botId } } })).group as Room;
  const refused = await request("POST", `/api/groups/${room.id}/messages`, { text: "@Atlas hello", threadId: room.threadId, threadRootId: "no-such-message" });
  expect(refused.status).toBe(404);
  const wrongType = await request("POST", `/api/groups/${room.id}/messages`, { text: "@Atlas hello", threadId: room.threadId, threadRootId: 7 });
  expect(wrongType.status).toBe(400);
  expect((await messages(room)).filter((message) => message.role === "user")).toEqual([]);
}, 120_000);
