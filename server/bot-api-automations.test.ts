import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { createBotApiAutomations } from "./bot-api-automations.ts";
import { createBotApiHost, type BotApiHostDeps } from "./bot-api-host.ts";
import { BotApiManager } from "./bot-api.ts";
import { createWebhookIngressHandler } from "./webhook-ingress.ts";
import type { WebhookManager } from "./webhooks.ts";

const dirs: string[] = [];
const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) await new Promise((resolve) => server.close(resolve));
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

type FakeRun = {
  id: string;
  routineId: string;
  botId: string;
  status: string;
  output?: string;
  threadId?: string;
  attention?: string;
  report?: { state: string };
};

/** One bot, one automation of its own, one of another bot's, and one that never finishes. */
async function harness(options: { owner?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "seira-bot-api-automations-"));
  dirs.push(dir);
  const manager = new BotApiManager({ file: join(dir, "bot-api.json") });
  const runs = new Map<string, FakeRun>();
  const automations = [
    { id: "auto-1", name: "Weekly check", botId: "b1", target: "bot" },
    { id: "auto-2", name: "Another bot's", botId: "b2", target: "bot" },
    { id: "auto-slow", name: "Slow", botId: "b1", target: "bot" },
  ];
  let started = 0;
  const runner = createBotApiAutomations({
    listAutomations: () => automations,
    runNow: (id) => {
      if (id === "auto-2") return null;
      started += 1;
      const run: FakeRun = { id: `run-${started}`, routineId: id, botId: "b1", status: "running" };
      runs.set(run.id, run);
      if (id === "auto-1") setTimeout(() => { run.status = "completed"; run.output = "The check is done."; run.threadId = "t-1"; }, 20);
      return run;
    },
    findRun: (id) => (runs.get(id) ?? null) as never,
    voice: () => ({ id: "voice-1", speak: true }),
    waitMs: 2_000,
  });
  const store = { bot: (id: string) => (id === "b1" ? { id: "b1", name: "Scout" } : undefined) } as unknown as BotApiHostDeps["store"];
  const host = createBotApiHost({
    store,
    manager,
    automations: runner,
    startTurn: async () => undefined,
    threadBusy: () => false,
    canStart: () => true,
    canConfine: () => true,
    hooksBaseUrl: () => "https://bots.example.test",
    manageRefusal: () => null,
    actsAsOwner: { available: () => true, refusal: () => null },
  });
  const webhooks = { authorize: () => false, recordUnauthorized: () => null } as unknown as WebhookManager;
  const handle = createWebhookIngressHandler(webhooks, undefined, host.door);
  const server = createServer((req, res) => { void handle(req, res); });
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const key = manager.enable("b1", "p_owner").key;
  if (options.owner !== false) manager.setActsAsOwner("b1", true);
  const call = async (method: string, path: string, bearer: string, body?: unknown) => {
    const response = await fetch(`${base}${path}`, {
      method,
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" },
      ...(method === "GET" ? {} : { body: body === undefined ? undefined : JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  return { call, key };
}

describe("the Bot API's automation door", () => {
  it("starts one of the bot's own automations and answers with what the bot said", async () => {
    const h = await harness();
    const answer = await h.call("POST", "/hooks/api/bots/b1/automations/auto-1/run", h.key, { wait: 5 });
    expect(answer.status).toBe(200);
    expect(answer.body).toEqual({
      run: { id: "run-1", status: "completed" },
      output: "The check is done.",
      thread: "t-1",
      voice: { id: "voice-1", speak: true },
      needsPerson: false,
      status: "done",
    });
  });

  it("refuses a key that does not act as the owner", async () => {
    const h = await harness({ owner: false });
    const answer = await h.call("POST", "/hooks/api/bots/b1/automations/auto-1/run", h.key, {});
    expect(answer.status).toBe(403);
    expect(String(answer.body.error)).toContain("owner");
  });

  it("refuses an automation that belongs to another bot, and one that does not exist", async () => {
    const h = await harness();
    expect((await h.call("POST", "/hooks/api/bots/b1/automations/auto-2/run", h.key, {})).status).toBe(404);
    expect((await h.call("POST", "/hooks/api/bots/b1/automations/nope/run", h.key, {})).status).toBe(404);
  });

  it("reads a run back", async () => {
    const h = await harness();
    expect((await h.call("POST", "/hooks/api/bots/b1/automations/auto-1/run", h.key, { wait: 5 })).status).toBe(200);
    const again = await h.call("GET", "/hooks/api/bots/b1/automations/auto-1/runs/run-1", h.key);
    expect(again.status).toBe(200);
    expect(again.body.output).toBe("The check is done.");
    expect((await h.call("GET", "/hooks/api/bots/b1/automations/auto-1/runs/run-9", h.key)).status).toBe(404);
  });

  it("answers working while the run is still going", async () => {
    const h = await harness();
    const answer = await h.call("POST", "/hooks/api/bots/b1/automations/auto-slow/run", h.key, { wait: 0 });
    expect(answer.status).toBe(202);
    expect(answer.body.status).toBe("working");
    expect(answer.body.run.status).toBe("running");
  });
});
