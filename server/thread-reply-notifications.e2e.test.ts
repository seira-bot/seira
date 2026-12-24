// Replies in a group chat's thread reach the people of that thread, through a real server: a self-hosted one with two
// signed-in people beside its owner, and a Team Cloud with a member who is tagged, limited and removed.
import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchVerificationServer, runControlSeira, type VerificationServer } from "../scripts/control-seira.ts";
import { launchCloudSendFixture, type CloudSendFixture, type CloudTeamFixture } from "../scripts/testing/cloud-send-fixture.ts";
import type { NotificationLogEntry } from "../shared/notification.ts";
import type { Message } from "./store.ts";
import { hostTimeout } from "./testing/host-timeout.ts";
import { openSse, type SseRecorder } from "./testing/sse.ts";

type Room = { id: string; threadId: string };

const notified = (stream: SseRecorder): NotificationLogEntry[] => stream.frames.filter((frame) => frame.kind === "notify").map((frame) => frame.notification);
const sent = (stream: SseRecorder, body: string) => stream.until((frame) => frame.kind === "notify" && frame.notification.body.includes(body), hostTimeout(30_000));

describe("a self-hosted server", () => {
  let fixture: VerificationServer;
  let upstream: Server;
  let botId = "";
  let answer = "I received your message.";
  const streams: SseRecorder[] = [];
  const REMOTE = { "x-forwarded-for": "198.51.100.21", "x-forwarded-proto": "https" };

  const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = { origin: fixture.info.url }) => {
    const response = await fetch(fixture.info.url + path, { method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    const result = await response.json() as Record<string, any>;
    expect(response.ok, `${method} ${path}: ${JSON.stringify(result)}`).toBe(true);
    return result;
  };
  const control = (args: string[]) => runControlSeira([...args, "--url", fixture.info.url]) as Promise<any>;
  const makeRoom = async (name: string) => (await api("POST", "/api/groups", { name, memberIds: [botId], setup: { bulletin: "", defaultResponder: { kind: "mentions" } } })).group as Room;
  const say = async (room: Room, text: string, threadRootId?: string, headers?: Record<string, string>, extra: Record<string, unknown> = {}) => {
    const { message } = await api("POST", `/api/groups/${room.id}/messages`, { text, threadId: room.threadId, ...(threadRootId ? { threadRootId } : {}), ...extra }, headers);
    expect((await control(["wait", "--channel", room.id, "--timeout", "30"])).status).toBe("settled");
    return message as Message;
  };
  const listen = async (headers: Record<string, string> = {}) => {
    const stream = await openSse(`${fixture.info.url}/api/events`, headers);
    streams.push(stream);
    return stream;
  };
  const pair = async (name: string) => {
    const opened = await api("POST", "/api/auth/pairing", { scopes: ["client"] });
    const paired = await api("POST", "/api/auth/pair", { code: opened.code, label: name }, REMOTE);
    return { ...REMOTE, authorization: `Bearer ${paired.token}` };
  };
  const feed = async (headers?: Record<string, string>) => ((await api("GET", "/api/notifications", undefined, headers)).notifications as NotificationLogEntry[]).filter((entry) => entry.kind === "thread-reply");

  beforeAll(async () => {
    upstream = createServer(async (req, res) => {
      if (req.url === "/v1/models") { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ data: [{ id: "fixture-model" }] })); return; }
      if (req.method === "GET") { res.writeHead(404); res.end(); return; }
      for await (const _chunk of req) { /* read to the end */ }
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: answer }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
    });
    await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
    const address = upstream.address();
    if (!address || typeof address === "string") throw new Error("fixture provider address missing");
    fixture = await launchVerificationServer();
    await api("PATCH", "/api/config", { openaiCompat: { key: "fixture-room-key", url: `http://127.0.0.1:${address.port}/v1`, model: "fixture-model" } });
    const { bot } = await control(["new-bot", "--name", "Atlas"]);
    await control(["set-model", "--bot", bot.id, "--instance", "openaiCompat", "--model", "fixture-model"]);
    botId = bot.id;
  }, hostTimeout(120_000));

  afterAll(async () => {
    for (const stream of streams) stream.close();
    await fixture?.close();
    upstream?.closeAllConnections();
    if (upstream) await new Promise<void>((resolve) => upstream.close(() => resolve()));
  });

  it("tells one person of a bot's answer in their thread, once, and never of their own reply", async () => {
    const room = await makeRoom("Solo");
    const stream = await listen();
    const root = await say(room, "Where are we?");
    await say(room, "A note to myself.", root.id);
    answer = "The **draft** is ready.";
    const asked = await say(room, "@Atlas and the draft?", root.id, undefined, { alsoInRoom: true });
    await sent(stream, "The draft is ready.");

    expect(notified(stream)).toEqual([expect.objectContaining({
      kind: "thread-reply", botId, botName: "Atlas", threadId: room.threadId, groupId: room.id, threadRootId: root.id,
      title: "Atlas replied in a thread in Solo", body: "The draft is ready.",
    })]);
    expect(notified(stream)[0]).not.toHaveProperty("fromPerson");
    expect(asked.threadRootId).toBe(root.id);
    expect(await feed()).toHaveLength(1);

    await say(room, "@Atlas in the room, please.");
    answer = "@you please choose a colour for the cover.";
    await say(room, "@Atlas anything else?", root.id);
    await sent(stream, "choose a colour");
    expect(notified(stream).map((one) => one.kind)).toEqual(["thread-reply", "mention"]);

    await api("PATCH", `/api/bots/${botId}`, { notifications: false });
    answer = "This one is quiet.";
    await say(room, "@Atlas once more.", root.id);
    await api("PATCH", `/api/bots/${botId}`, { notifications: true });
    answer = "This one is heard.";
    await say(room, "@Atlas and again.", root.id);
    await sent(stream, "This one is heard.");
    expect(notified(stream).map((one) => one.body)).not.toContain("This one is quiet.");
  }, hostTimeout(120_000));

  it("tells each other person of a reply, keeps one unread entry for a burst, and stops when a person is removed", async () => {
    const room = await makeRoom("Launch");
    const grace = await pair("Grace"), outsider = await pair("Bystander");
    const [owner, graces, bystanders] = [await listen(), await listen(grace), await listen(outsider)];
    const root = await say(room, "What do we call it?");
    await say(room, "Comet.", root.id, grace);
    await sent(owner, "Comet.");
    expect(notified(owner)).toEqual([expect.objectContaining({ kind: "thread-reply", fromPerson: "Grace", title: "Grace replied in a thread in Launch", threadRootId: root.id })]);

    await say(room, "Too short.", root.id);
    await say(room, "Halley, then.", root.id);
    await sent(graces, "Halley, then.");
    expect(notified(graces).map((one) => one.body)).toEqual(["Too short.", "Halley, then."]);
    expect((await feed(grace)).map((entry) => entry.body)).toEqual(["Halley, then."]);
    expect((await feed()).filter((entry) => entry.threadId === room.threadId).map((entry) => entry.body)).toEqual(["Comet."]);

    const session = ((await api("GET", "/api/auth/sessions")).sessions as Array<{ id: string; label: string }>).find((one) => one.label === "Grace")!;
    await api("DELETE", `/api/auth/sessions/${session.id}`);
    await say(room, "Grace is not here any more.", root.id);
    await say(room, "Let me in too.", root.id, outsider);
    await sent(owner, "Let me in too.");
    expect(notified(graces).map((one) => one.body)).not.toContain("Grace is not here any more.");
    expect(notified(bystanders)).toEqual([]);
    expect(await feed(outsider)).toEqual([]);
    expect((await feed()).map((entry) => entry.body)).not.toContain("Grace is not here any more.");
  }, hostTimeout(120_000));
});

describe("a Team Cloud", () => {
  const OLIVE = { email: "olive@example.com", role: "owner" as const };
  const ADA = { email: "ada@example.com", role: "member" as const };
  const BOB = { email: "bob@example.com", role: "member" as const };
  const ENGINE = `process.env.FAKE_CLAUDE_REPLY_FILE = process.env.FAKE_CLAUDE_FIXTURE_DIR + "/reply.txt";`;
  let fx: CloudSendFixture, team: CloudTeamFixture;
  let room: Room, otterId = "";
  const token: Record<string, string> = {};
  const streams: Record<string, SseRecorder> = {};

  const as = async (who: string, method: string, path: string, body?: unknown, status = [200, 201, 202]) => {
    const got = await team.as(token[who]!, method, path, body);
    expect(status, `${method} ${path}: ${JSON.stringify(got.body)}`).toContain(got.status);
    return got.body as Record<string, any>;
  };
  const say = async (who: string, text: string, threadRootId?: string) =>
    (await as(who, "POST", `/api/groups/${room.id}/messages`, { text, threadId: room.threadId, ...(threadRootId ? { threadRootId } : {}) })).message as Message;
  const feed = async (who: string) => ((await as(who, "GET", "/api/notifications")).notifications as NotificationLogEntry[]).filter((entry) => entry.kind === "thread-reply");

  beforeAll(async () => {
    fx = await launchCloudSendFixture({ onePasswordToken: `ops_fake-team-${randomBytes(8).toString("hex")}`, team: { id: "team-threads-1", name: "Acme", engine: ENGINE, roster: true } });
    team = fx.team!;
    writeFileSync(join(team.home, "reply.txt"), "The numbers are in.");
    for (const [who, member] of Object.entries({ olive: OLIVE, ada: ADA, bob: BOB })) {
      const paired = await team.pair(member);
      expect(paired.token, JSON.stringify(paired.body)).toBeTruthy();
      token[who] = paired.token!;
    }
    otterId = (await as("olive", "POST", "/api/bots", { name: "Otter", section: "Sales" })).bot.id;
    await as("olive", "PUT", `/api/bots/${otterId}/access`, { everyone: "chat", people: {} });
    const heronId = (await as("olive", "POST", "/api/bots", { name: "Heron", section: "Ops" })).bot.id;
    await as("olive", "PUT", `/api/bots/${heronId}/access`, { everyone: "chat", people: {} });
    room = (await as("olive", "POST", "/api/groups", { memberIds: [otterId], name: "Sales desk", section: "Sales", setup: { bulletin: "", defaultResponder: { kind: "mentions" } } })).group;
    for (const who of ["olive", "ada", "bob"]) streams[who] = await openSse(`${team.base}/api/events`, { ...fx.edge, authorization: `Bearer ${token[who]}` });
  }, hostTimeout(180_000));

  afterAll(async () => {
    for (const stream of Object.values(streams)) stream.close();
    await fx?.close();
  });

  it("tells the author and the others in the thread, each on their own stream, and a tagged person only of the tag", async () => {
    const root = await say("ada", "Who has the numbers?");
    await say("olive", "I will ask around.", root.id);
    await sent(streams.ada!, "I will ask around.");
    expect(notified(streams.ada!)).toEqual([expect.objectContaining({ kind: "thread-reply", fromPerson: "Olive", threadRootId: root.id, groupId: room.id })]);
    expect(notified(streams.olive!)).toEqual([]);

    await say("bob", "@Ada they are on the desk.", root.id);
    await sent(streams.olive!, "they are on the desk");
    await sent(streams.ada!, "they are on the desk");
    expect(notified(streams.ada!).map((one) => one.kind)).toEqual(["thread-reply", "mention"]);
    expect(notified(streams.olive!).map((one) => one.kind)).toEqual(["thread-reply"]);

    await say("bob", "@Otter are they in?", root.id);
    for (const who of ["olive", "ada", "bob"]) await sent(streams[who]!, "The numbers are in.");
    expect(notified(streams.bob!)).toEqual([expect.objectContaining({ kind: "thread-reply", botId: otterId, title: "Otter replied in a thread in Sales desk" })]);
    expect((await feed("olive")).map((entry) => entry.body)).toEqual(["The numbers are in."]);
  }, hostTimeout(120_000));

  it("tells nobody who may no longer see the group chat, and lists nothing of it to them", async () => {
    const root = await say("ada", "One more question.");
    await say("olive", "Go ahead.", root.id);
    await sent(streams.ada!, "Go ahead.");
    expect((await feed("ada")).length).toBeGreaterThan(0);

    await as("olive", "PUT", "/api/department-access", { entry: ADA.email, access: { departments: [{ name: "Ops", level: "chat" }], bots: [] } });
    await say("bob", "Not for Ada.", root.id);
    await sent(streams.olive!, "Not for Ada.");
    expect(streams.ada!.frames.filter((frame) => JSON.stringify(frame).includes("Not for Ada."))).toEqual([]);
    expect(await feed("ada")).toEqual([]);

    await as("olive", "PUT", "/api/department-access", { entry: ADA.email, access: null });
    expect((await feed("ada")).map((entry) => entry.body)).not.toContain("Not for Ada.");
  }, hostTimeout(120_000));
});
