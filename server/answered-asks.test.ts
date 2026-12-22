import { rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { beforeEach, describe, expect, it } from "vitest";
import type { OptionCardData } from "../shared/wire.ts";
import type { AnsweredAsk } from "../shared/today.ts";
import { SEES_EVERYTHING, VisibleSet } from "./bot-visibility.ts";
import { DATA_DIR } from "./config.ts";
import { closeMessageDb } from "./message-db.ts";
import { requiredScope } from "./request-auth.ts";
import { createTodayRoutes, type TodayRouteDeps } from "./routes/today.ts";
import type { RouteContext } from "./routes/table.ts";
import { Store } from "./store.ts";

const NOW = new Date(2026, 9, 17, 15, 0).getTime();
const DAY = 24 * 60 * 60_000;
const PATH = "/api/needs-you/answered";

beforeEach(() => {
  closeMessageDb();
  rmSync(DATA_DIR, { recursive: true, force: true });
});

function setup(deps: Partial<Pick<TodayRouteDeps, "visibleFor" | "asks">> = {}) {
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const atlas = store.createBot({ name: "Atlas" });
  const pepper = store.createBot({ name: "Pepper" });
  const route = createTodayRoutes({
    visibleFor: () => new VisibleSet(store.bots, store.groups, SEES_EVERYTHING),
    sources: () => ({ bots: store.bots, groups: store.groups, routines: null, engines: [], parked: [] }),
    now: () => NOW, ...deps,
  });
  let asked = 0;
  const card = (threadId: string, at: number, fields: object) => store.appendMessage(threadId, {
    role: "bot", kind: "options", at, card: { title: "Which list?", subtitle: "", options: ["A", "B"], requestId: `r${++asked}`, requestType: "question", ...fields },
  });
  const get = async (query = "", method = "GET") => {
    const sent: { status?: number; body?: any } = {};
    const url = new URL(PATH + query, "http://127.0.0.1");
    await route({
      req: {} as IncomingMessage, res: {} as ServerResponse, url, path: url.pathname, method,
      auth: { kind: "loopback", scopes: ["client"] }, readBody: (async () => ({})) as RouteContext["readBody"],
      json: ((_res: ServerResponse, status: number, body: unknown) => { sent.status = status; sent.body = body; }) as RouteContext["json"],
    });
    return { status: sent.status, items: sent.body.items as AnsweredAsk[] };
  };
  return { store, atlas, pepper, card, get };
}

const answer = (text: string): Partial<OptionCardData> => ({ answered: "answer", answeredText: text });

describe("GET /api/needs-you/answered", () => {
  it("lists answered questions and approvals, newest first, with who answered", async () => {
    const w = setup();
    const question = w.card(w.atlas.threadId, NOW - 3_000, { ...answer("B"), answeredBy: { kind: "session", name: "Ada", person: "person-key" } });
    const generic = w.card(w.pepper.threadId, NOW - 2_000, { title: "Your bot has a question", subtitle: "CSV or Excel?", ...answer("CSV"), answeredBy: { kind: "bot", name: "Atlas" } });
    const approval = w.card(w.atlas.threadId, NOW - 1_000, { title: "Run a command?", subtitle: "rm -rf build", requestType: "permission", tool: "Bash", answered: "deny", answeredBy: { kind: "loopback", via: "call" } });
    w.card(w.atlas.threadId, NOW - 500, {});
    const { status, items } = await w.get();
    expect(status).toBe(200);
    expect(items).toEqual([
      { id: approval.id, at: NOW - 1_000, botId: w.atlas.id, threadId: w.atlas.threadId, kind: "approval", title: "Run a command?", tool: "Bash", answer: "deny", answeredBy: { kind: "loopback" } },
      { id: generic.id, at: NOW - 2_000, botId: w.pepper.id, threadId: w.pepper.threadId, kind: "question", title: "CSV or Excel?", answer: "answer", text: "CSV", answeredBy: { kind: "bot", name: "Atlas" } },
      { id: question.id, at: NOW - 3_000, botId: w.atlas.id, threadId: w.atlas.threadId, kind: "question", title: "Which list?", answer: "answer", text: "B", answeredBy: { kind: "session", name: "Ada" } },
    ]);
  });

  it("leaves out sign-in, settings and proposal cards, fields it does not know, and cards nobody answered", async () => {
    const w = setup();
    for (const fields of [
      { appSettingRequest: { setting: "x" } }, { accessRequest: { botId: "b" } }, { outsideWrite: { kind: "memory" } }, { quotaSwitch: { engines: [] } },
      { teamMemoryRequest: {} }, { mcpRequest: {} }, { computerAsk: {} }, { requestType: "permission", answered: "allow", yourComputer: { app: "Notes" } }, { waitRequest: {} }, { aLaterKind: true },
    ]) w.card(w.atlas.threadId, NOW - 1_000, { ...answer("hidden"), ...fields });
    w.store.appendMessage(w.atlas.threadId, { role: "bot", kind: "options", at: NOW - 1_000, signIn: {}, secret: {}, card: { title: "Sign in", subtitle: "", options: [], ...answer("hidden") } } as never);
    w.card(w.atlas.threadId, NOW - 1_000, { answered: "unavailable", dismissed: true });
    w.card(w.atlas.threadId, NOW - 1_000, { requestType: "permission", tool: "Bash", answered: "deny", dismissed: true });
    w.card(w.atlas.threadId, NOW - 1_000, { answered: "answer" });
    expect((await w.get()).items).toEqual([]);
  });

  it("hides a secret that was typed as an answer, and never sends a tool's input", async () => {
    const w = setup();
    const token = `ghp_${"a1B2".repeat(9)}`;
    const typed = w.card(w.atlas.threadId, NOW - 2_000, {});
    w.store.patchMessage(w.atlas.threadId, typed.id, { card: { ...typed.card!, ...answer(`use ${token}`) } });
    w.card(w.atlas.threadId, NOW - 1_000, { title: "Run a command?", subtitle: "deploy --to prod", requestType: "permission", tool: "Bash", answered: "allow", commandAllowlist: { command: "deploy --to prod", cwd: "/srv" } });
    const { items } = await w.get();
    expect(items).toHaveLength(2);
    expect(JSON.stringify(items)).not.toContain(token);
    expect(JSON.stringify(items)).not.toMatch(/deploy|\/srv/u);
  });

  it("leaves out a tool name that is a sentence, and a question that ended without an answer", async () => {
    const w = setup();
    const sentence = w.card(w.atlas.threadId, NOW - 1_000, { title: "Run a command?", requestType: "permission", tool: "Run rm -rf /srv/x?", answered: "allow" });
    w.card(w.atlas.threadId, NOW - 2_000, { answered: "deny" });
    expect((await w.get()).items).toEqual([{ id: sentence.id, at: NOW - 1_000, botId: w.atlas.id, threadId: w.atlas.threadId, kind: "approval", title: "Run a command?", answer: "allow" }]);
  });

  it("lists a routine's card and its copy in the reported chat once", async () => {
    const w = setup();
    w.card(w.pepper.threadId, NOW - 3_000, answer("earlier"));
    const original = w.card(w.pepper.threadId, NOW - 2_000, answer("B"));
    const copy = w.store.appendMessage(w.atlas.threadId, { role: "bot", kind: "options", at: NOW - 1_000, card: original.card!,
      automation: { routineId: "r", runId: "run", name: "Report", trigger: "schedule", executionThreadId: w.pepper.threadId, scheduledFor: NOW - 4_000, copyOf: original.id } });
    expect((await w.get("?limit=2")).items.map((item) => [item.id, item.text])).toEqual([[copy.id, "B"], [expect.any(String), "earlier"]]);
  });

  it("keeps to the conversations and asks that are this person's, before it counts", async () => {
    let hidden = "";
    const w = setup({ asks: (_auth, botId) => botId !== hidden });
    const shown = w.card(w.atlas.threadId, NOW - 10_000, answer("mine"));
    hidden = w.pepper.id;
    for (let i = 0; i < 5; i += 1) w.card(w.pepper.threadId, NOW - 1_000 - i, answer("theirs"));
    expect((await w.get("?limit=1")).items.map((item) => item.id)).toEqual([shown.id]);
  });

  it("gives nothing from a bot that this person cannot see", async () => {
    const w: ReturnType<typeof setup> = setup({ visibleFor: () => new VisibleSet(w.store.bots.map((bot) => bot.id === w.pepper.id ? { ...bot, visibility: "admins" as const } : bot), [], { kind: "member", email: "ada@example.test" }) });
    const shown = w.card(w.atlas.threadId, NOW - 2_000, answer("shared"));
    w.card(w.pepper.threadId, NOW - 1_000, answer("private"));
    expect((await w.get("?limit=1")).items.map((item) => item.id)).toEqual([shown.id]);
  });

  it("gives 20 unless asked, at most 50, and nothing older than 30 days", async () => {
    const w = setup();
    for (let i = 0; i < 60; i += 1) w.card(w.atlas.threadId, NOW - 1_000 * (i + 1), answer(String(i)));
    expect((await w.get()).items.map((item) => item.text)).toEqual(Array.from({ length: 20 }, (_, i) => String(i)));
    expect((await w.get("?limit=500")).items).toHaveLength(50);
    for (const bad of ["?limit=0", "?limit=-1", "?limit=1.5", "?limit=all"]) expect((await w.get(bad)).status, bad).toBe(400);
    expect((await w.get("", "POST")).status).toBe(405);
  });

  it("goes back 30 days", async () => {
    const w = setup();
    w.card(w.atlas.threadId, NOW - 31 * DAY, answer("old"));
    const kept = w.card(w.atlas.threadId, NOW - 29 * DAY, answer("kept"));
    expect((await w.get()).items.map((item) => item.id)).toEqual([kept.id]);
  });

  it("is a read that a paired client may make", () => {
    expect(requiredScope("GET", PATH)).toBe("client");
    expect(requiredScope("POST", PATH)).not.toBe("client");
  });
});
