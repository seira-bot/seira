import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { AdminActionRow } from "../admin-activity.ts";
import { json, readBody } from "../harness/http.ts";
import type { RequestAuth } from "../request-auth.ts";
import { startFakeWhatsAppAgent } from "../testing/fake-whatsapp-agent.ts";
import type { FakeWhatsAppAgent } from "../testing/fake-whatsapp-agent.ts";
import { createWaAgentClient } from "../whatsapp-agent/client.ts";
import { whatsappAgentPolicy } from "../whatsapp-agent/eligibility.ts";
import type { WhatsAppAgentServer } from "../whatsapp-agent/eligibility.ts";
import { WHATSAPP_AGENT_FILE, WHATSAPP_AGENT_KEY_FILE, WhatsAppAgentStore } from "../whatsapp-agent/store.ts";
import { createWhatsAppAgentRoutes } from "./whatsapp-agent.ts";
import type { WhatsAppAgentRouteDeps } from "./whatsapp-agent.ts";
import { dispatchRoutes } from "./table.ts";

const KEY = "test-key-1234";
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const run of cleanup.splice(0).reverse()) await run();
});

const ADMIN: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const ONE_PERSON: WhatsAppAgentServer = { hosted: false, sharedFullAccess: false, team: false, personalCloud: false, shared: false, admins: [] };
const sessionOf = (email: string): RequestAuth => ({ kind: "session", via: "cookie", scopes: ["admin"], session: { email, scopes: ["admin"], label: "laptop" } }) as never;

async function setup(options: { enabled?: boolean; available?: boolean; server?: WhatsAppAgentServer; auth?: RequestAuth; baseUrl?: string } = {}) {
  const fake: FakeWhatsAppAgent = await startFakeWhatsAppAgent({ key: KEY });
  cleanup.push(() => fake.close());
  const dir = mkdtempSync(join(tmpdir(), "wa-routes-"));
  cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
  const store = new WhatsAppAgentStore(dir);
  const baseUrl = options.baseUrl ?? fake.url;
  const rows: Array<Omit<AdminActionRow, "at" | "actor">> = [];
  const calls = { begin: [] as string[], halt: [] as string[], check: [] as string[] };
  const policy = options.server ? whatsappAgentPolicy(() => options.server!) : null;
  const deps: WhatsAppAgentRouteDeps = {
    enabled: () => options.enabled ?? true,
    available: policy?.available ?? (() => options.available ?? true),
    owner: policy?.owner ?? (() => true),
    bot: (id) => (id === "bot-1" ? { id, name: "Scout" } : null),
    store,
    probe: async (key) => ({ nextOffset: (await createWaAgentClient({ baseUrl, key }).pollUpdates({ timeout: 0 })).nextOffset }),
    now: () => Date.UTC(2026, 11, 9, 12),
    begin: (id) => void calls.begin.push(id),
    halt: async (id) => void calls.halt.push(id),
    check: (id) => void calls.check.push(id),
    sendTest: async () => {
      const to = store.get("bot-1")?.creatorId;
      await createWaAgentClient({ baseUrl, key: KEY, sleep: async () => undefined }).sendMessage(to!, { type: "text", text: { body: "hi" } });
    },
    record: (_auth, row) => void rows.push(row),
  };
  const routes = [createWhatsAppAgentRoutes(deps)];
  const server: Server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    try {
      const handled = await dispatchRoutes(routes, { req, res, url, path: url.pathname, method: req.method ?? "GET", auth: options.auth ?? ADMIN, json, readBody });
      if (!handled) json(res, 404, { from: "inline routes" });
    } catch (error) {
      json(res, 500, { error: String(error) });
    }
  });
  await new Promise<void>((ready) => server.listen(0, "127.0.0.1", ready));
  cleanup.push(() => new Promise<void>((done) => server.close(() => done())));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/bots`;
  const seen: string[] = [];
  const call = async (method: string, path: string, body?: unknown) => {
    const response = await fetch(`${base}${path}`, { method, ...(body !== undefined ? { body: JSON.stringify(body), headers: { "content-type": "application/json" } } : {}) });
    const text = await response.text();
    seen.push(text);
    return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
  };
  return { fake, dir, store, rows, calls, call, seen };
}

describe("WhatsApp agent routes", () => {
  it("shows a bot that is not set up", async () => {
    const { call } = await setup();
    expect(await call("GET", "/bot-1/whatsapp-agent")).toEqual({
      status: 200, body: { available: true, state: "not_set_up", messagesToday: 0, canUndo: false },
    });
    expect((await call("GET", "/nobody/whatsapp-agent")).status).toBe(404);
  });

  it("saves a good key sealed with mode 0600", async () => {
    const { call, dir, store, rows, calls } = await setup();
    const answer = await call("PUT", "/bot-1/whatsapp-agent", { key: `  ${KEY}  ` });
    expect(answer.status).toBe(200);
    expect(answer.body).toMatchObject({ state: "waiting_first_message", keyTail: "1234", messagesToday: 0 });
    expect(store.get("bot-1")?.key).toBe(KEY);
    expect(statSync(join(dir, WHATSAPP_AGENT_FILE)).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, WHATSAPP_AGENT_KEY_FILE)).mode & 0o777).toBe(0o600);
    expect(calls.begin).toEqual(["bot-1"]);
    expect(rows).toEqual([{ category: "bot", action: "bot.whatsapp.connect", target: { kind: "bot", id: "bot-1", name: "Scout" } }]);
  });

  it("refuses a key with spaces or the wrong length", async () => {
    const { call, store } = await setup();
    for (const key of ["short", "has a space inside", `${"k".repeat(4_097)}`]) {
      expect((await call("PUT", "/bot-1/whatsapp-agent", { key })).status).toBe(400);
    }
    expect(store.get("bot-1")).toBeNull();
  });

  it.each([[400, 100], [401, 190]])("refuses a key the platform answers %i/%i, and saves nothing", async (status, code) => {
    const { call, store, fake, calls } = await setup();
    fake.failNext("updates", { status, code });
    const answer = await call("PUT", "/bot-1/whatsapp-agent", { key: KEY });
    expect(answer.status).toBe(422);
    expect(answer.body.code).toBe("key_rejected");
    expect(store.get("bot-1")).toBeNull();
    expect(calls.begin).toEqual([]);
  });

  it("refuses a key another poll holds", async () => {
    const { call, store, fake } = await setup();
    fake.failNext("updates", { status: 409, code: 1752041 });
    const answer = await call("PUT", "/bot-1/whatsapp-agent", { key: KEY });
    expect(answer.status).toBe(422);
    expect(answer.body.code).toBe("used_elsewhere");
    expect(store.get("bot-1")).toBeNull();
  });

  it("answers unreachable when the platform does not answer", async () => {
    const closed = await startFakeWhatsAppAgent();
    const url = closed.url;
    await closed.close();
    const { call, store } = await setup({ baseUrl: url });
    const answer = await call("PUT", "/bot-1/whatsapp-agent", { key: KEY });
    expect(answer.status).toBe(422);
    expect(answer.body.code).toBe("unreachable");
    expect(store.get("bot-1")).toBeNull();
  });

  it("starts a new conversation when a key is replaced, and carries nothing of the old connection", async () => {
    const { call, store } = await setup();
    await call("PUT", "/bot-1/whatsapp-agent", { key: KEY });
    const first = store.get("bot-1")!.connection;
    store.patch("bot-1", { threadId: "thread-1", threadCreatorId: "user:1000001", creatorId: "user:1000001", pending: [{ id: "wamid.A", sent: 1, sending: true }], uncertain: ["wamid.B"], offset: "999999" });
    await call("PUT", "/bot-1/whatsapp-agent", { key: KEY });
    const record = store.get("bot-1")!;
    expect(first).toMatch(/^[0-9a-f]{32}$/u);
    expect(record.connection).toMatch(/^[0-9a-f]{32}$/u);
    expect(record.connection).not.toBe(first);
    expect(record.state).toBe("waiting_first_message");
    for (const field of ["threadId", "threadCreatorId", "creatorId", "pending", "uncertain"] as const) expect(record[field]).toBeUndefined();
    expect(record.offset).not.toBe("999999");
  });

  it("keeps the conversation for its person only when the owner asks, and still drops the person and owed replies", async () => {
    const { call, store } = await setup();
    await call("PUT", "/bot-1/whatsapp-agent", { key: KEY });
    store.patch("bot-1", { threadId: "thread-1", threadCreatorId: "user:1000001", creatorId: "user:1000001", pending: [{ id: "wamid.A", sent: 0 }] });
    await call("PUT", "/bot-1/whatsapp-agent", { key: KEY, keepConversation: true });
    const record = store.get("bot-1")!;
    expect(record).toMatchObject({ threadId: "thread-1", threadCreatorId: "user:1000001", state: "waiting_first_message" });
    expect(record.creatorId).toBeUndefined();
    expect(record.pending).toBeUndefined();
  });

  it("sends the test message only after the person wrote first", async () => {
    const { call, store, fake } = await setup();
    await call("PUT", "/bot-1/whatsapp-agent", { key: KEY });
    const before = await call("POST", "/bot-1/whatsapp-agent/test");
    expect(before.status).toBe(409);
    expect(before.body.code).toBe("not_connected");
    store.patch("bot-1", { creatorId: fake.creator });
    expect(await call("POST", "/bot-1/whatsapp-agent/test")).toEqual({ status: 200, body: { sent: true } });
    expect(fake.sent).toHaveLength(1);
    store.patch("bot-1", { creatorId: "user:9999999" });
    const refused = await call("POST", "/bot-1/whatsapp-agent/test");
    expect(refused.status).toBe(422);
    expect(refused.body.code).toBe("not_creator");
  });

  const leak = `Upstream words for ${KEY} and user:1000001`;
  const refusal = (code: string, errorCode: string, error: string) => ({ status: 422, body: { error, code, errorCode } });

  it.each([
    [{ status: 401, code: 190 }, refusal("key_rejected", "SEI-TOOL-214", "WhatsApp did not accept this key. Make a new key in WhatsApp and paste it here.")],
    [{ status: 409, code: 1752041 }, refusal("used_elsewhere", "SEI-TOOL-215", "This key is already in use somewhere else. Make a new key in WhatsApp and paste it here.")],
    [{ status: 503, code: 131016 }, refusal("unreachable", "SEI-TOOL-308", "Seira could not reach WhatsApp. Check the connection and try again.")],
  ])("answers a refused connect (%o) with its code, and nothing of the platform's words", async (answer, expected) => {
    const { call, fake } = await setup();
    fake.failNext("updates", { ...answer, message: leak });
    expect(await call("PUT", "/bot-1/whatsapp-agent", { key: KEY })).toEqual(expected);
  });

  const notSent = refusal("bad_request", "SEI-TOOL-310", "WhatsApp could not send the message.");
  it.each([
    [{ status: 401, code: 190 }, 1, refusal("key_rejected", "SEI-TOOL-214", "WhatsApp did not accept this key. Make a new key in WhatsApp and paste it here.")],
    [{ status: 409, code: 1752041 }, 1, refusal("used_elsewhere", "SEI-TOOL-215", "This key is already in use somewhere else. Make a new key in WhatsApp and paste it here.")],
    [{ status: 429, code: 130429 }, 4, refusal("rate_limited", "SEI-TOOL-307", "WhatsApp is busy. Try again in a minute.")],
    [{ status: 503, code: 131016 }, 1, refusal("unreachable", "SEI-TOOL-308", "Seira could not reach WhatsApp. Check the connection and try again.")],
    [{ status: 403, code: 131005 }, 1, refusal("not_creator", "SEI-TOOL-108", "WhatsApp did not accept the message. Send a message to the agent in WhatsApp first, then try again.")],
    [{ status: 500, code: 2 }, 1, refusal("uncertain", "SEI-TOOL-309", "WhatsApp did not confirm the message. Look in WhatsApp before you try again.")],
    [{ status: 400, code: 100 }, 1, notSent],
    [{ status: 400, code: 131053 }, 1, { ...notSent, body: { ...notSent.body, code: "too_big" } }],
  ])("answers a refused test message (%o) with its code, and nothing of the platform's words", async (answer, times, expected) => {
    const { call, store, fake } = await setup();
    await call("PUT", "/bot-1/whatsapp-agent", { key: KEY });
    store.patch("bot-1", { creatorId: fake.creator });
    for (let sent = 0; sent < times; sent += 1) fake.failNext("messages", { ...answer, message: leak });
    expect(await call("POST", "/bot-1/whatsapp-agent/test")).toEqual(expected);
  });

  it("wakes the poller on a check", async () => {
    const { call, calls } = await setup();
    await call("PUT", "/bot-1/whatsapp-agent", { key: KEY });
    expect((await call("POST", "/bot-1/whatsapp-agent/check")).status).toBe(200);
    expect(calls.check).toEqual(["bot-1"]);
  });

  it("disconnects with an Undo, and restores once", async () => {
    const { call, store, rows, calls } = await setup();
    await call("PUT", "/bot-1/whatsapp-agent", { key: KEY });
    const connection = store.get("bot-1")!.connection;
    expect(await call("DELETE", "/bot-1/whatsapp-agent")).toEqual({ status: 200, body: { removed: true, undoMs: 60_000 } });
    expect(calls.halt).toContain("bot-1");
    expect(store.get("bot-1")).toBeNull();
    expect((await call("GET", "/bot-1/whatsapp-agent")).body).toMatchObject({ state: "not_set_up", canUndo: true });
    const back = await call("POST", "/bot-1/whatsapp-agent/restore");
    expect(back.status).toBe(200);
    expect(back.body).toMatchObject({ state: "waiting_first_message", canUndo: false });
    expect(store.get("bot-1")?.key).toBe(KEY);
    expect(store.get("bot-1")?.connection).toBe(connection);
    const gone = await call("POST", "/bot-1/whatsapp-agent/restore");
    expect(gone.status).toBe(410);
    expect(gone.body.code).toBe("undo_expired");
    expect(rows.map((row) => row.action)).toEqual(["bot.whatsapp.connect", "bot.whatsapp.remove", "bot.whatsapp.restore"]);
  });

  it("drops the Undo when a new key is saved", async () => {
    const { call } = await setup();
    await call("PUT", "/bot-1/whatsapp-agent", { key: KEY });
    await call("DELETE", "/bot-1/whatsapp-agent");
    await call("PUT", "/bot-1/whatsapp-agent", { key: KEY });
    expect((await call("GET", "/bot-1/whatsapp-agent")).body).toMatchObject({ canUndo: false });
    const late = await call("POST", "/bot-1/whatsapp-agent/restore");
    expect(late.status).toBe(410);
  });

  it("counts today's messages", async () => {
    const { call, store } = await setup();
    await call("PUT", "/bot-1/whatsapp-agent", { key: KEY });
    store.patch("bot-1", { countDay: "2026-12-09", count: 4, lastMessageAt: 5 });
    expect((await call("GET", "/bot-1/whatsapp-agent")).body).toMatchObject({ messagesToday: 4, lastMessageAt: 5 });
    store.patch("bot-1", { countDay: "2026-12-08" });
    expect((await call("GET", "/bot-1/whatsapp-agent")).body).toMatchObject({ messagesToday: 0 });
  });

  it("is not available on a server more than one person uses", async () => {
    const { call, store } = await setup({ available: false });
    const shown = await call("GET", "/bot-1/whatsapp-agent");
    expect(shown.body).toMatchObject({ available: false, refusal: expect.stringContaining("only you use") });
    const put = await call("PUT", "/bot-1/whatsapp-agent", { key: KEY });
    expect(put.status).toBe(403);
    expect(put.body.code).toBe("not_available_here");
    expect(store.get("bot-1")).toBeNull();
  });

  it.each([
    ["a team's Cloud", { ...ONE_PERSON, team: true, shared: true }],
    ["a hosted workspace", { ...ONE_PERSON, hosted: true }],
    ["a shared workspace with full access", { ...ONE_PERSON, hosted: true, sharedFullAccess: true, shared: true }],
    ["a server with members", { ...ONE_PERSON, shared: true }],
    ["a server with two admins", { ...ONE_PERSON, admins: ["a@example.com", "b@example.com"] }],
  ] as const)("on %s, refuses every change but a disconnect, through the server policy", async (_name, server) => {
    const { call, store, calls } = await setup({ server });
    expect((await call("GET", "/bot-1/whatsapp-agent")).body).toMatchObject({ available: false });
    for (const [method, path] of [["PUT", ""], ["POST", "/test"], ["POST", "/check"], ["POST", "/restore"]] as const) {
      const answer = await call(method, `/bot-1/whatsapp-agent${path}`, method === "PUT" ? { key: KEY } : undefined);
      expect(answer.status).toBe(403);
      expect(answer.body.code).toBe("not_available_here");
    }
    expect(store.get("bot-1")).toBeNull();
    expect(calls.begin).toEqual([]);
  });

  it("lets only the one admin named by address connect, test, check or restore", async () => {
    const server = { ...ONE_PERSON, admins: ["owner@example.com"] };
    const other = await setup({ server, auth: sessionOf("other@example.com") });
    for (const [method, path] of [["PUT", ""], ["POST", "/test"], ["POST", "/check"], ["POST", "/restore"]] as const) {
      const answer = await other.call(method, `/bot-1/whatsapp-agent${path}`, method === "PUT" ? { key: KEY } : undefined);
      expect(answer.status).toBe(403);
      expect(answer.body).toMatchObject({ code: "forbidden", error: expect.stringContaining("owner") });
    }
    expect(other.store.get("bot-1")).toBeNull();
    const owner = await setup({ server, auth: sessionOf("owner@example.com") });
    expect((await owner.call("PUT", "/bot-1/whatsapp-agent", { key: KEY })).status).toBe(200);
    expect(owner.calls.begin).toEqual(["bot-1"]);
  });

  it("does not exist while the preview gate is off", async () => {
    const { call } = await setup({ enabled: false });
    for (const [method, path] of [["GET", ""], ["PUT", ""], ["POST", "/test"], ["POST", "/check"], ["DELETE", ""], ["POST", "/restore"]] as const) {
      const answer = await call(method, `/bot-1/whatsapp-agent${path}`, method === "PUT" ? { key: KEY } : undefined);
      expect(answer.status).toBe(404);
      expect(answer.body.code).toBe("not_available");
    }
  });

  it("needs the admin scope", async () => {
    const { call } = await setup({ auth: { kind: "loopback", scopes: ["client"] } });
    expect((await call("GET", "/bot-1/whatsapp-agent")).status).toBe(403);
    expect((await call("PUT", "/bot-1/whatsapp-agent", { key: KEY })).status).toBe(403);
  });

  it("leaves other paths alone", async () => {
    const { call } = await setup();
    expect((await call("GET", "/bot-1/other")).body).toEqual({ from: "inline routes" });
  });

  it("never puts the key or the person in an answer or an Activity row", async () => {
    const { call, store, fake, rows, seen } = await setup();
    await call("PUT", "/bot-1/whatsapp-agent", { key: KEY });
    store.patch("bot-1", { creatorId: fake.creator, offset: "123456789012345678" });
    await call("GET", "/bot-1/whatsapp-agent");
    await call("POST", "/bot-1/whatsapp-agent/test");
    await call("POST", "/bot-1/whatsapp-agent/check");
    await call("DELETE", "/bot-1/whatsapp-agent");
    await call("POST", "/bot-1/whatsapp-agent/restore");
    const everything = [...seen, JSON.stringify(rows)].join("\n");
    for (const secret of [KEY, fake.creator, "123456789012345678"]) expect(everything).not.toContain(secret);
    expect(JSON.stringify(rows)).not.toContain("1234");
  });
});
