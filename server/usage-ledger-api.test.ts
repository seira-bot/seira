import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { launchVerificationServer, runControlSeira, type VerificationServer } from "../scripts/control-seira.ts";

describe("usage ledger through real turns", () => {
  let session: VerificationServer;

  beforeEach(async () => {
    session = await launchVerificationServer();
  }, 60_000);

  afterEach(async () => {
    console.info(JSON.stringify(session.info));
    await session.close();
  });

  const control = (args: string[]) => runControlSeira([...args, "--url", session.info.url]) as Promise<any>;
  const api = (path: string, init: RequestInit = {}) => fetch(`${session.info.url}${path}`, init);
  const jsonRequest = (body: unknown, token?: string): RequestInit => ({
    method: "POST",
    headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: JSON.stringify(body),
  });
  const pair = async (label: string, scopes?: string[]) => {
    const opened = (await (await api("/api/auth/pairing", jsonRequest(scopes ? { scopes } : {}))).json()) as { code: string };
    const paired = (await (await api("/api/auth/pair", jsonRequest({ code: opened.code, label }))).json()) as { token: string };
    expect(paired.token).toBeTypeOf("string");
    return paired.token;
  };

  it("writes one row per settled turn naming who asked, and reports it by person, bot and model", async () => {
    const created = await control(["new-bot", "--name", "Ledger probe"]);
    const botId = created.bot.id as string;

    await control(["send", "--bot", botId, "--text", "hello from the owner"]);
    expect(JSON.stringify(await control(["wait", "--bot", botId, "--timeout", "30"]))).toContain("settled");

    const phone = await pair("Ada's phone");
    const sent = await api(`/api/bots/${encodeURIComponent(botId)}/messages`, jsonRequest({ text: "hello from a phone" }, phone));
    expect([200, 201, 202]).toContain(sent.status);
    expect(JSON.stringify(await control(["wait", "--bot", botId, "--timeout", "30"]))).toContain("settled");

    const file = join(session.info.dataDir, "usage", `${new Date().toISOString().slice(0, 7)}.jsonl`);
    await expect.poll(() => (existsSync(file) ? readFileSync(file, "utf8").trim().split("\n").length : 0), { timeout: 10_000 }).toBe(2);
    const rows = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(rows[0]).toMatchObject({
      botId, botName: "Ledger probe", instanceId: "claude", driverKind: "claudeAgent", costUsd: 0.01, trigger: { kind: "owner" },
    });
    expect(rows[0].input).toBeGreaterThanOrEqual(10);
    expect(rows[0].output).toBeGreaterThanOrEqual(1);
    expect(rows[0].model).toBeTypeOf("string");
    expect(rows[1]).toMatchObject({ botId, costUsd: 0.01, trigger: { kind: "user", label: "Ada's phone" } });
    expect(readFileSync(file, "utf8")).not.toContain("hello from");

    const byUser = (await (await api("/api/usage?groupBy=user")).json()) as any;
    expect(byUser.groups.map((g: any) => [g.key, g.turns, g.costUsd])).toEqual(
      expect.arrayContaining([["owner", 1, 0.01], ["user:ada's phone", 1, 0.01]]),
    );
    expect(byUser.total).toMatchObject({ turns: 2, unpriced: 0 });
    expect(byUser.total.costUsd).toBeCloseTo(0.02, 6);
    const byBot = (await (await api("/api/usage?groupBy=bot")).json()) as any;
    expect(byBot.groups).toEqual([expect.objectContaining({ key: `bot:${botId}`, label: "Ledger probe", turns: 2 })]);

    const bySource = (await (await api("/api/usage?groupBy=source")).json()) as any;
    expect(bySource.groups.map((g: any) => [g.key, g.turns])).toEqual(expect.arrayContaining([["source:owner", 1], ["source:person", 1]]));
    const byChat = (await (await api("/api/usage?groupBy=thread")).json()) as any;
    expect(byChat.groups).toEqual([expect.objectContaining({ key: `thread:${rows[0].threadId}`, turns: 2, chat: expect.objectContaining({ ownerId: botId, ownerName: "Ledger probe" }) })]);
    expect(byChat.groups[0].chat.title).toMatch(/\S/);
    const today = new Date().toISOString().slice(0, 10);
    const activity = (await (await api(`/api/usage/activity?from=${today}&to=${today}&tz=Asia/Jakarta`)).json()) as any;
    expect(activity.days).toEqual([expect.objectContaining({ day: today, turns: 2 })]);
    expect(activity.days[0].tokens).toBeGreaterThan(0);
    expect(activity.busiest).toMatchObject({ weekday: expect.any(Number), hour: expect.any(Number) });
    expect((await api(`/api/usage/activity?from=${today}&to=${today}&tz=Mars/Base`)).status).toBe(400);
    expect((await api("/api/usage/activity?from=2025-01-01&to=2026-06-01")).status).toBe(400);
    expect(await (await api(`/api/usage/flags?from=${today}&to=${today}`)).json(), "two short turns stand out in nothing").toMatchObject({ count: 0, runs: [] });
    expect((await api(`/api/usage/flags?from=${today}&to=2020-01-01`)).status).toBe(400);
    expect(await (await api(`/api/plan-usage/history?from=${today}&to=${today}`)).json(), "no plan reported its use").toMatchObject({ windows: [] });
    expect((await api(`/api/plan-usage/history?from=${today}&to=2020-01-01`)).status).toBe(400);

    const csv = await api("/api/usage.csv");
    expect(csv.headers.get("content-type")).toContain("text/csv");
    expect((await csv.text()).trim().split("\n")).toHaveLength(3);

    const client = await pair("Client phone", ["client"]);
    expect((await api("/api/usage", { headers: { authorization: `Bearer ${client}` } })).status).toBe(403);
    expect((await api("/api/usage.csv", { headers: { authorization: `Bearer ${client}` } })).status).toBe(403);
    expect((await api("/api/usage/activity", { headers: { authorization: `Bearer ${client}` } })).status).toBe(403);
    expect((await api("/api/plan-usage/history", { headers: { authorization: `Bearer ${client}` } })).status).toBe(403);
    expect((await api("/api/usage/flags", { headers: { authorization: `Bearer ${client}` } })).status).toBe(403);
    expect((await api("/api/storage", { headers: { authorization: `Bearer ${client}` } })).status).toBe(403);

    // What a paired phone's Spending and Data pages read, with the admin scope.
    const reader = { headers: { authorization: `Bearer ${await pair("Admin phone")}` } };
    const totals = await api("/api/usage?groupBy=bot", reader);
    expect(totals.status).toBe(200);
    expect(await totals.json()).toMatchObject({ groupBy: "bot", budget: null, caps: { server: {}, bots: {}, caps: [] } });
    const storage = await api("/api/storage", reader);
    expect(storage.status).toBe(200);
    expect(((await storage.json()) as any).bots.map((bot: { botId: string }) => bot.botId)).toContain(botId);
    // A session names its person, so the chats it gets are the ones it may see; through the companion there are none.
    expect((await api("/api/usage?groupBy=thread", reader)).status).toBe(200);
    expect((await api("/api/usage?groupBy=thread", { headers: { ...reader.headers, "x-seira-companion": "1" } })).status).toBe(403);
  }, 120_000);

  it("counts annoyance only in what the owner's own device typed, and shows it to nobody else", async () => {
    const created = await control(["new-bot", "--name", "Tone probe"]);
    const botId = created.bot.id as string;
    const settled = async () => expect(JSON.stringify(await control(["wait", "--bot", botId, "--timeout", "30"]))).toContain("settled");
    await control(["send", "--bot", botId, "--text", "hello, wtf"]);
    await settled();

    const owner = await pair("Owner's phone");
    const send = async (text: string, token?: string, over: Record<string, unknown> = { typed: true }) => {
      expect([200, 201, 202]).toContain((await api(`/api/bots/${encodeURIComponent(botId)}/messages`, jsonRequest({ text, ...over }, token))).status);
      await settled();
    };
    await send("ugh. that's wrong", owner);
    await send("wtf from a script on this machine");
    const client = await pair("Client phone", ["client"]);
    await send("wtf from someone else's phone", client);
    await send("wtf from an MCP client with the owner's sign-in", owner, {});
    await send("wtf from a job nobody watches", owner, { typed: true, unwatched: true });
    await send("thanks", owner, { typed: true, sendId: "0b6c2f8e-6d0c-4d5e-9a53-6f1f0a7c1e11" });
    await send("thanks", owner, { typed: true, sendId: "0b6c2f8e-6d0c-4d5e-9a53-6f1f0a7c1e11" });
    expect((await api(`/api/bots/${encodeURIComponent(botId)}/messages`, jsonRequest({ text: "ugh", typed: "yes" }, owner))).status).toBe(400);

    const as = (token?: string) => api("/api/usage/annoyance", token ? { headers: { authorization: `Bearer ${token}` } } : {});
    const seen = await as(owner);
    expect(seen.status).toBe(200);
    const view = (await seen.json()) as any;
    expect(view).toMatchObject({ messages: 2, annoyed: 1, bots: [{ key: `bot:${botId}`, label: "Tone probe", messages: 2, annoyed: 1 }] });
    expect(view.models).toHaveLength(1);
    const month = new Date().toISOString().slice(0, 7);
    const kept = readFileSync(join(session.info.dataDir, "usage", "annoyance", `${month}.jsonl`), "utf8").trim().split("\n").map((line) => JSON.parse(line));
    expect(kept.map(({ at: _at, threadId: _threadId, ...row }) => row)).toEqual([{ signals: { exasperation: 1, correction: 1 } }, { send: "0b6c2f8e-6d0c-4d5e-9a53-6f1f0a7c1e11" }]);

    const check = (method: string, path: string, body: object | undefined, token?: string) => api(`/api/usage/annoyance/${path}`, {
      ...(body ? jsonRequest(body, token) : token ? { headers: { authorization: `Bearer ${token}` } } : {}), method,
    });
    const range = { from: `${month}-01`, to: new Date().toISOString().slice(0, 10) };
    for (const [method, path, body] of [["GET", "check", undefined], ["DELETE", "check", undefined], ["POST", "check", { quote: "x" }], ["POST", "quote", range]] as const) {
      expect((await check(method, path, body, client)).status, `${method} ${path} from a member's phone`).toBe(403);
      expect((await check(method, path, body)).status, `${method} ${path} from a headless loopback`).toBe(403);
    }
    expect(await (await check("GET", "check", undefined, owner)).json()).toEqual({ missing: "key" });
    const unquoted = await check("POST", "quote", range, owner);
    expect([unquoted.status, await unquoted.json()]).toEqual([409, expect.objectContaining({ missing: "key" })]);
    expect((await check("POST", "quote", { from: "2026-13-01", to: "x" }, owner)).status).toBe(400);
    expect((await check("POST", "check", { quote: "x" }, owner)).status).toBe(409);
    expect((await as(client)).status).toBe(403);
    expect((await as()).status, "a headless loopback, where a bot's own shell can reach the server").toBe(403);
    expect((await api("/api/usage/annoyance?from=2026-13-01", { headers: { authorization: `Bearer ${owner}` } })).status).toBe(400);
  }, 120_000);

  it("checks the owner's messages with their own decision model only once they confirm the quote", async () => {
    const asked: any[] = [];
    const gateway = createServer((req, res) => {
      let body = "";
      req.on("data", (chunk) => { body += chunk; });
      req.on("end", () => {
        const request = JSON.parse(body);
        const one = (id: string, question: any) => question.type === "noul" ? { type: "noul", noul: 1 }
          : question.type === "score" ? { type: "score", score: 2, probabilities: { 0: 0, 1: 0, 2: 1, 3: 0 } }
            : { type: "choice", choice: "bot", probabilities: { bot: 1, other: 0, nothing: 0 }, id };
        if (request.questions.aim) asked.push(request.state);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ answers: Object.fromEntries(Object.entries(request.questions).map(([id, question]) => [id, one(id, question)])) }));
      });
    });
    await new Promise<void>((resolve) => gateway.listen(0, "127.0.0.1", resolve));
    try {
      const botId = (await control(["new-bot", "--name", "Tone probe"])).bot.id as string;
      const owner = await pair("Owner's browser");
      const as = (path: string, init: RequestInit = {}) => api(path, { ...init, headers: { "content-type": "application/json", authorization: `Bearer ${owner}` } });
      for (const [text, sendId] of [["hello", "5d0c0b8e-0001-4d5e-9a53-6f1f0a7c1e11"], ["lama banget dah", "5d0c0b8e-0002-4d5e-9a53-6f1f0a7c1e11"]] as const) {
        expect((await as(`/api/bots/${encodeURIComponent(botId)}/messages`, { method: "POST", body: JSON.stringify({ text, typed: true, sendId }) })).status).toBe(202);
        expect(JSON.stringify(await control(["wait", "--bot", botId, "--timeout", "30"]))).toContain("settled");
      }
      const baseUrl = `http://127.0.0.1:${(gateway.address() as AddressInfo).port}`;
      const saved = await as("/api/config", { method: "PUT", body: JSON.stringify({ decider: { provider: "custom", customKey: "k", customBaseUrl: baseUrl, customModel: "tiny" } }) });
      expect(saved.status, await saved.clone().text()).toBe(200);
      const today = new Date().toISOString().slice(0, 10);
      const annoyance = async () => (await as(`/api/usage/annoyance?from=${today}&to=${today}`)).json() as Promise<any>;
      expect(await annoyance()).toMatchObject({ messages: 1, annoyed: 0, judged: 0 });
      const { quote } = await (await as("/api/usage/annoyance/quote", { method: "POST", body: JSON.stringify({ from: today, to: today }) })).json() as any;
      expect(quote).toMatchObject({ messages: 1, left: 0, provider: "custom", model: "tiny", costUsd: null });
      expect(asked).toEqual([]);
      expect((await as("/api/usage/annoyance/check", { method: "POST", body: JSON.stringify({ quote: quote.id }) })).status).toBe(202);
      await expect.poll(async () => ((await (await as("/api/usage/annoyance/check")).json()) as any).run, { timeout: 10_000 }).toEqual({ running: false, total: 1, done: 1, failed: 0 });
      expect(asked).toEqual([{ message: "lama banget dah" }]);
      expect(await annoyance()).toMatchObject({ messages: 1, annoyed: 1, judged: 1 });
    } finally {
      await new Promise((resolve) => gateway.close(resolve));
    }
  }, 120_000);
});
