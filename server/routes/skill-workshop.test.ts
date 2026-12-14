import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";

import type { WorkshopAction, WorkshopEvaluation, WorkshopView } from "../../shared/skill-workshop.ts";
import { requiredScope, serviceAllowed, type RequestAuth } from "../request-auth.ts";
import type { BotRecord } from "../store.ts";
import { createSkillWorkshopRoutes } from "./skill-workshop.ts";
import { PASS } from "./table.ts";

const path = "/api/bots/report-bot/skill-workshop";
const owner: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const member = { kind: "session", scopes: ["client"] } as unknown as RequestAuth;
const service: RequestAuth = { kind: "loopback", scopes: ["client"], trust: "service" };
const view: WorkshopView = { projects: [], drafts: [], skills: [] };
const id = "eeae27cc-ac92-402a-af09-e07aaeb501ca";
const revision = { name: "report", sha256: "b".repeat(64) };
const pin = { action: "pin", value: true, ...revision };
const positive = { input: "Write a report.", shouldTrigger: true, required: ["dates"], baseline: "No details", candidate: "Two dates" };
const negative = { input: "Define a report.", shouldTrigger: false, required: [], baseline: "", candidate: "" };

function fixture(reply: WorkshopView | WorkshopEvaluation | { error: string } = view) {
  const bot = { id: "report-bot" } as BotRecord;
  const store = { bot: vi.fn((key: string) => key === bot.id ? bot : null) };
  const workshop = { view: vi.fn(() => view), act: vi.fn((_bot: BotRecord, _input: WorkshopAction) => reply) };
  const busy = vi.fn(() => false);
  const handle = createSkillWorkshopRoutes({ store, workshop, busy });
  const request = async (method: string, body?: unknown, auth = owner, target = path, type = "application/json") => {
    const sent: { status: number; response: unknown }[] = [];
    const setHeader = vi.fn();
    const readBody = vi.fn(async () => body);
    const result = await handle({
      path: target, method, auth, url: new URL(target, "http://localhost"),
      req: { headers: { "content-type": type } } as IncomingMessage, res: { setHeader } as unknown as ServerResponse,
      readBody, json: (_res, status, response) => { sent.push({ status, response }); },
    });
    return { result, sent: sent[0], readBody, setHeader };
  };
  return { bot, store, workshop, busy, request };
}

describe("skill workshop routes", () => {
  it("does not expose a workshop to members, internal paths or a shared server's local callers", async () => {
    const { request, store } = fixture();
    for (const method of ["GET", "POST"]) {
      expect(requiredScope(method, path)).toBe("admin");
      expect(serviceAllowed(method, path)).toBe(false);
      for (const auth of [member, service]) {
        const { sent, readBody } = await request(method, pin, auth);
        expect(sent?.status).toBe(403);
        expect(readBody).not.toHaveBeenCalled();
      }
    }
    expect((await request("POST", pin, owner, "/api/internal/bots/report-bot/skill-workshop")).result).toBe(PASS);
    expect((await request("DELETE")).result).toBe(PASS);
    expect(store.bot).not.toHaveBeenCalled();
  });

  it("sends the local bot's view privately and accepts versioned commands", async () => {
    const { request, bot, workshop } = fixture();
    const { sent, setHeader } = await request("GET");
    expect(sent).toEqual({ status: 200, response: view });
    expect(setHeader).toHaveBeenCalledWith("Cache-Control", "no-store");
    const changed = await request("POST", pin, owner, path, "application/json; charset=utf-8");
    expect(changed.sent).toEqual(sent);
    expect(changed.readBody).toHaveBeenCalledWith(expect.anything(), 256 * 1024);
    expect(workshop.act).toHaveBeenCalledWith(bot, pin);
  });

  it("checks ownership and maintenance after the body arrives and passes conflicts through", async () => {
    const { request, busy, store, workshop, bot } = fixture({ error: "Version changed." });
    expect((await request("POST", pin, owner, "/api/bots/missing/skill-workshop")).sent?.status).toBe(404);
    store.bot.mockReturnValueOnce({ ...bot, home: { place: "second", placeName: "Other", botId: bot.id } });
    expect((await request("POST", pin)).sent?.status).toBe(404);
    busy.mockReturnValueOnce(true);
    expect((await request("POST", pin)).sent?.status).toBe(409);
    expect(workshop.act).not.toHaveBeenCalled();
    expect((await request("POST", pin)).sent).toEqual({ status: 409, response: { error: "Version changed." } });
  });

  it("rejects extra fields, invalid paths, missing revisions and oversized or incomplete comparisons", async () => {
    const { request, workshop } = fixture();
    expect((await request("POST", pin, owner, path, "text/plain")).sent?.status).toBe(415);
    for (const input of [
      { ...pin, bot: "second" }, { ...pin, name: "../report" }, { ...pin, sha256: "" },
      { action: "approve", id, tested: true }, { action: "outcome", ...revision, passed: "yes" },
      { action: "evaluate", id, cases: [positive] },
      { action: "evaluate", id, cases: [positive, { ...negative, url: "example" }] },
      { action: "evaluate", id, cases: [{ ...positive, candidate: "x".repeat(8193) }, negative] },
    ]) expect((await request("POST", input)).sent?.status).toBe(400);
    expect(workshop.act).not.toHaveBeenCalled();
  });

  it("accepts a bounded offline comparison with an empty response for a near miss", async () => {
    const evaluation = { total: 2, baselinePassed: 1, candidatePassed: 2, regressions: [], improved: true };
    const { request } = fixture(evaluation);
    const { sent } = await request("POST", { action: "evaluate", id, cases: [positive, negative] });
    expect(sent).toEqual({ status: 200, response: evaluation });
  });
});
