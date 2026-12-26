import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { launchVerificationServer, type VerificationServer } from "../scripts/control-seira.ts";

describe("a bot's backup models and prompt cache from a paired phone", () => {
  let fixture: VerificationServer;
  let admin: string;
  let chatOnly: string;
  let models: string[];
  let started: string;
  let gate: string;

  const api = async (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${fixture.info.url}${path}`, {
      method, headers: { "content-type": "application/json", ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as any };
  };
  const as = (token: string) => ({ authorization: `Bearer ${token}` });
  const pair = async (scopes: string[]) => {
    const invitation = await api("POST", "/api/auth/pairing", { scopes, device: "phone" });
    return (await api("POST", "/api/auth/pair", { code: invitation.body.code })).body.token as string;
  };
  const claude = (model: string) => ({ instanceId: "claude", model });
  const newBot = async (name: string) => (await api("POST", "/api/bots", { name, modelSelection: claude(models[0]!) })).body.bot;
  const botState = async (id: string) => (await api("GET", "/api/bots?messages=1")).body.bots.find((bot: any) => bot.id === id);

  beforeAll(async () => {
    fixture = await launchVerificationServer();
    started = join(fixture.info.dataDir, "started.json");
    gate = join(fixture.info.dataDir, "finish");
    const wrapper = join(fixture.info.dataDir, "slow-claude.mjs");
    writeFileSync(wrapper, [
      "#!/usr/bin/env node",
      'process.env.FAKE_CLAUDE_MODE = "slow";',
      `process.env.FAKE_CLAUDE_SLOW_FINISH_GATE = ${JSON.stringify(gate)};`,
      `process.env.FAKE_CLAUDE_DUMP = ${JSON.stringify(started)};`,
      `await import(${JSON.stringify(pathToFileURL(join(process.cwd(), "server/testing/fake-claude-cli.ts")).href)});`,
    ].join("\n"), { mode: 0o700 });
    expect((await api("PATCH", "/api/instances/claude", { cli: wrapper })).status).toBe(200);
    models = (await api("GET", "/api/instances")).body.instances.find((instance: any) => instance.instanceId === "claude").models.options.map((model: any) => model.id);
    expect(models.length).toBeGreaterThanOrEqual(3);
    admin = await pair(["client", "admin"]);
    chatOnly = await pair(["client"]);
  }, 60_000);

  afterAll(async () => { await fixture?.close(); });

  it("lets an admin phone save, reorder and clear the backups and set the cache to each value, leaving the model alone", async () => {
    const bot = await newBot("Backups");
    // A second thread: a phone must name the thread for a model, but backups belong to the whole bot.
    expect((await api("POST", `/api/bots/${bot.id}/tasks`, { title: "Second" })).status).toBe(201);
    const send = (body: unknown) => api("PATCH", `/api/bots/${bot.id}/model`, body, as(admin));

    const [first, second] = [claude(models[1]!), claude(models[2]!)];
    for (const chain of [[first, second], [second, first], []]) {
      const saved = await send({ fallback: chain });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      expect(saved.body.bot.fallback).toEqual(chain);
      expect((await botState(bot.id)).fallback).toEqual(chain);
    }
    for (const value of [true, false, null]) {
      const saved = await send({ cacheKeepWarm: value });
      expect(saved.status, JSON.stringify(saved.body)).toBe(200);
      expect((await botState(bot.id)).cacheKeepWarm ?? null).toBe(value);
    }
    expect((await send({ fallback: [first, first] })).body.bot.fallback).toEqual([first]);
    expect((await botState(bot.id)).modelSelection).toEqual(claude(models[0]!));

    expect((await send({ ...claude(models[1]!), fallback: [] })).status).toBe(409);
    expect((await botState(bot.id)).fallback).toEqual([first]);
  }, 30_000);

  it("takes both fields together with a model, and saves nothing when one part is refused", async () => {
    const bot = await newBot("Together");
    const send = (body: unknown) => api("PATCH", `/api/bots/${bot.id}/model`, body, as(admin));
    const saved = await send({ ...claude(models[1]!), fallback: [claude(models[2]!)], cacheKeepWarm: true });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    const kept = { modelSelection: claude(models[1]!), fallback: [claude(models[2]!)], cacheKeepWarm: true };
    expect(await botState(bot.id)).toMatchObject(kept);

    const six = Array.from({ length: 6 }, (_, index) => claude(`model-${index}`));
    for (const refused of [
      { fallback: six }, { fallback: "claude" }, { fallback: null }, { fallback: [{ instanceId: "claude" }] }, { fallback: [{ instanceId: "no-such-engine", model: "x" }] },
      { cacheKeepWarm: "yes" }, { fallback: [], cacheKeepWarm: 1 }, { ...claude("no-such-model"), fallback: [], cacheKeepWarm: null },
      { ...claude(models[0]!), cacheKeepWarm: "yes" }, { fallback: [], approvalMode: "full" }, {},
    ]) expect((await send(refused)).status, JSON.stringify(refused)).toBe(400);
    expect(await botState(bot.id)).toMatchObject(kept);
    expect((await api("PATCH", "/api/bots/no-such-bot/model", { fallback: [] }, as(admin))).status).toBe(404);
  }, 30_000);

  it("refuses both fields to a chat-only phone, which still changes its thread's model", async () => {
    const bot = await newBot("Chat only");
    for (const body of [{ fallback: [claude(models[1]!)] }, { cacheKeepWarm: true }, { ...claude(models[1]!), cacheKeepWarm: true }]) {
      expect((await api("PATCH", `/api/bots/${bot.id}/model`, body, as(chatOnly))).status, JSON.stringify(body)).toBe(403);
    }
    const state = await botState(bot.id);
    expect([state.fallback ?? [], state.cacheKeepWarm ?? null]).toEqual([[], null]);
    expect((await api("PATCH", `/api/bots/${bot.id}/tasks/${bot.threadId}`, { modelSelection: claude(models[1]!) }, as(chatOnly))).status).toBe(200);
  }, 30_000);

  it("keeps the general bot route closed to a paired phone", async () => {
    const bot = await newBot("General route");
    expect((await api("PATCH", `/api/bots/${bot.id}`, { fallback: [claude(models[1]!)] }, as(admin))).status).toBe(403);
    expect((await api("PATCH", `/api/bots/${bot.id}`, { cacheKeepWarm: true }, as(admin))).status).toBe(403);
  }, 30_000);

  it("lets a local script add a backup only while every bot is idle, whatever headers it sends", async () => {
    const bot = await newBot("Script");
    const worker = await newBot("Worker");
    const path = `/api/bots/${bot.id}/model`;
    const [first, second] = [claude(models[1]!), claude(models[2]!)];
    expect((await api("PATCH", path, { fallback: [first] })).status).toBe(200);

    expect((await api("POST", `/api/bots/${worker.id}/messages`, { text: "Keep working", threadId: worker.threadId })).status).toBe(202);
    await expect.poll(() => existsSync(started), { timeout: 15_000 }).toBe(true);
    expect((await botState(worker.id)).busy).toBe(true);
    for (const headers of [{}, { origin: fixture.info.url }, { "x-seira-companion": "1", "x-seira-companion-device": "made-up" }]) {
      expect((await api("PATCH", path, { fallback: [first, second] }, headers as Record<string, string>)).status, JSON.stringify(headers)).toBe(409);
    }
    expect((await botState(bot.id)).fallback).toEqual([first]);
    expect((await api("PATCH", path, { fallback: [first, second] }, as(admin))).status).toBe(200);
    expect((await api("PATCH", path, { fallback: [second, first] })).status).toBe(200);
    expect((await api("PATCH", path, { fallback: [second] })).status).toBe(200);

    writeFileSync(gate, "finish");
    await expect.poll(async () => (await botState(worker.id)).busy, { timeout: 15_000 }).toBe(false);
    expect((await api("PATCH", path, { fallback: [second, first] })).status).toBe(200);
  }, 60_000);
});
