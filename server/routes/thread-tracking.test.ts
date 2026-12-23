import { rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";

import { launchVerificationServer, type VerificationServer } from "../../scripts/control-seira.ts";
import { DATA_DIR } from "../config.ts";
import type { ModelSelection } from "../contracts.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store } from "../store.ts";
import { dontTrackCount } from "../thread-tracking.ts";
import { dispatchRoutes } from "./table.ts";
import { createThreadTrackingRoutes, type ThreadTrackingDeps } from "./thread-tracking.ts";

const selection = (): ModelSelection => ({ instanceId: "claude", model: "default" });

describe("the tracked work routes", () => {
  const servers: Server[] = [];
  beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));
  afterEach(async () => {
    await Promise.all(servers.splice(0).map((server) => new Promise((done) => server.close(done))));
  });

  async function fixture(overrides: Partial<ThreadTrackingDeps> = {}) {
    const store = new Store(selection);
    const bot = store.createBot({ name: "Ana" }, { seedMessages: false });
    const mate = store.createBot({ name: "Ben" }, { seedMessages: false });
    const task = store.createTask(bot.id, "Launch plan", false)!;
    const room = store.createGroup("Launch room", [bot.id, mate.id])!;
    const roomTask = store.createGroupTask(room.id, "Print run", false)!;
    const routes = [createThreadTrackingRoutes({ store, cloudThreadRefusal: () => null, groupThreadIsWorking: () => false, language: () => undefined, ...overrides })];
    const server = createServer(async (req, res) => {
      const url = new URL(req.url ?? "/", "http://localhost");
      const auth = { kind: "loopback", scopes: ["admin", "client"] } as RequestAuth;
      if (!await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody })) json(res, 404, { from: "no route" });
    });
    servers.push(server);
    await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const post = async (threadId: string, action: string, body?: unknown) => {
      const response = await fetch(`${base}/api/threads/${threadId}/${action}`, { method: "POST", headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
      return { status: response.status, body: await response.json() as Record<string, unknown> };
    };
    const lines = (threadId: string) => store.messagesFor(threadId).filter((message) => message.tracking).map((message) => [message.role, message.kind, message.tracking, message.tool?.name]);
    return { store, bot, task, room, roomTask, post, lines };
  }

  for (const kind of ["bot", "room"] as const) {
    it(`tracks, renames and stops tracking a ${kind}'s thread, with one system line for each change`, async () => {
      const { store, bot, task, room, roomTask, post, lines } = await fixture();
      const threadId = kind === "bot" ? task.threadId : roomTask.threadId;
      const record = (from = store) => kind === "bot" ? from.taskByThread(bot.id, threadId)! : from.groupTaskByThread(room.id, threadId)!;

      expect(await post(threadId, "track")).toEqual({ status: 200, body: { threadId, tracked: true, title: record().title, changed: true } });
      expect((await post(threadId, "track")).body.changed).toBe(false);
      expect(await post(threadId, "rename", { title: "  Spring\nlaunch " })).toEqual({ status: 200, body: { threadId, tracked: true, title: "Spring launch", changed: true } });
      expect((await post(threadId, "rename", { title: "Spring launch" })).body.changed).toBe(false);
      expect(record(new Store(selection))).toMatchObject({ tracked: true, title: "Spring launch" });

      expect(await post(threadId, "untrack")).toEqual({ status: 200, body: { threadId, tracked: false, title: "Spring launch", changed: true } });
      expect((await post(threadId, "untrack")).body.changed).toBe(false);
      const saved = record(new Store(selection));
      expect(saved.tracked).toBeUndefined();
      expect(saved.untrackedAt).toBeGreaterThan(0);
      expect(lines(threadId)).toEqual([
        ["bot", "activity", "tracked", "notice: Tracking this as work."],
        ["bot", "activity", "renamed", "notice: This work is now called “Spring launch”."],
        ["bot", "activity", "untracked", "notice: Not tracking this as work."],
      ]);

      await post(threadId, "track");
      expect(record(new Store(selection)).untrackedAt).toBeUndefined();
    });
  }

  it("refuses a caller who may not change the conversation, and changes nothing", async () => {
    const { store, bot, task, roomTask, post } = await fixture({ cloudThreadRefusal: () => "not yours" });
    for (const threadId of [task.threadId, roomTask.threadId]) {
      for (const [action, body] of [["track"], ["untrack"], ["rename", { title: "Mine" }]] as const) {
        expect(await post(threadId, action, body)).toEqual({ status: 403, body: { error: "not yours" } });
      }
      expect(store.messagesFor(threadId)).toEqual([]);
    }
    expect(store.taskByThread(bot.id, task.threadId)).toMatchObject({ title: "Launch plan" });
    expect(store.taskByThread(bot.id, task.threadId)?.tracked).toBeUndefined();
  });

  it("answers 404 for an unknown or trashed thread and for a bot-to-bot channel", async () => {
    const { store, bot, task, room, post } = await fixture();
    store.trashTasks(bot.id, [task.threadId]);
    const dm = store.createGroup("Ana and Ben", [...room.memberIds], true)!;
    for (const threadId of ["nothing", task.threadId, dm.threadId]) {
      for (const action of ["track", "untrack", "rename"]) expect((await post(threadId, action, { title: "New" })).status, `${threadId} ${action}`).toBe(404);
    }
  });

  it("renames only tracked work, with a real title, and not while a room works", async () => {
    let working = false;
    const { task, roomTask, post, lines } = await fixture({ groupThreadIsWorking: () => working });
    expect((await post(task.threadId, "rename", { title: "New" })).status).toBe(409);
    await post(task.threadId, "track");
    for (const body of [undefined, {}, { title: "" }, { title: " \n\u200b" }, { title: 4 }, { title: "x".repeat(81) }, { title: "New", tracking: "tracked" }]) {
      expect((await post(task.threadId, "rename", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(lines(task.threadId)).toHaveLength(1);
    await post(roomTask.threadId, "track");
    working = true;
    expect((await post(roomTask.threadId, "rename", { title: "New" })).status).toBe(409);
    expect((await post(roomTask.threadId, "untrack")).status).toBe(200);
  });

  it("counts the threads of a chat that a person chose not to track, each once", async () => {
    const { store, bot, room, roomTask, post } = await fixture();
    const second = store.createTask(bot.id, "Second", false)!, third = store.createTask(bot.id, "Third", false)!;
    for (const action of ["track", "untrack", "track", "untrack"]) await post(second.threadId, action);
    for (const action of ["track", "untrack"]) await post(third.threadId, action);
    await post(roomTask.threadId, "track");
    expect(dontTrackCount(store.bot(bot.id)!)).toBe(2);
    expect(dontTrackCount(store.group(room.id)!)).toBe(0);
    await post(third.threadId, "track");
    expect(dontTrackCount(store.bot(bot.id)!)).toBe(1);
    store.trashTasks(bot.id, [second.threadId]);
    expect(dontTrackCount(store.bot(bot.id)!)).toBe(0);
  });

  it("hands a fork neither the mark nor its system line", async () => {
    const { store, bot, task, post } = await fixture();
    await post(task.threadId, "track");
    const line = store.appendMessage(task.threadId, { role: "user", kind: "text", text: "Plan the launch" });
    const fork = store.forkTask(bot.id, task.threadId, line.id)!;
    expect(fork.tracked).toBeUndefined();
    expect(store.messagesFor(fork.threadId)).toHaveLength(2);
    expect(store.messagesFor(fork.threadId).some((message) => message.tracking)).toBe(false);
  });
});

describe("tracked work on a running server", () => {
  let fixture: VerificationServer;
  const api = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method, headers: { "content-type": "application/json", origin: fixture.info.url }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as any };
  };
  beforeAll(async () => { fixture = await launchVerificationServer(); });
  afterAll(async () => { await fixture?.close(); });

  it("keeps a message from posing as the system line, and a thread setting from setting the mark", async () => {
    const bot = (await api("POST", "/api/bots", { name: "Tracking fixture" })).body.bot;
    const { threadId } = (await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Launch" })).body.task;
    const words = "notice: Tracking this as work.";
    await api("POST", `/api/bots/${bot.id}/messages`, { text: words, threadId, role: "bot", kind: "activity", tracking: "tracked", tool: { name: words, ok: true } });
    expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${threadId}`, { tracked: true })).status).toBe(400);
    const read = async () => (await api("GET", `/api/threads/${threadId}/messages?limit=50`)).body.messages as any[];
    const forged = await read();
    expect(forged.filter((message) => message.text === words)).toMatchObject([{ role: "user", kind: "text" }]);
    expect(forged.some((message) => message.tracking !== undefined)).toBe(false);

    expect((await api("POST", `/api/threads/${threadId}/track`)).body).toMatchObject({ tracked: true, changed: true });
    expect((await read()).filter((message) => message.tracking)).toMatchObject([{ role: "bot", kind: "activity", tracking: "tracked", tool: { name: words } }]);
    const seen = (await api("GET", "/api/bots?messages=0")).body.bots.find((one: any) => one.id === bot.id).tasks.find((one: any) => one.threadId === threadId);
    expect(seen.tracked).toBe(true);
  });
});
