import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { DATA_DIR, loadConfig, saveConfig } from "../config.ts";
import type { RequestAuth } from "../request-auth.ts";
import { createUsageCapRoutes } from "../routes/usage-caps.ts";
import type { RouteContext } from "../routes/table.ts";
import { Store } from "../store.ts";
import type { UsageCapsConfig } from "../usage-caps.ts";
import { createGoneBotCaps } from "./gone-bot-caps.ts";
import { createUsageCapGate } from "./usage-cap-gate.ts";

const CONFIG = join(DATA_DIR, "config.json");

beforeEach(() => {
  rmSync(DATA_DIR, { recursive: true, force: true });
  mkdirSync(DATA_DIR, { recursive: true });
});

/** One start of the server's cap parts over the real store, config file and route. */
function start() {
  const cfg = loadConfig();
  const store = new Store(() => ({ instanceId: "claude", model: "claude-sonnet-5" }));
  const save = vi.fn((usageCaps: UsageCapsConfig) => { saveConfig({ usageCaps }); Object.assign(cfg, loadConfig()); });
  const gone = createGoneBotCaps({ store, caps: () => cfg.usageCaps, save });
  const gate = createUsageCapGate({ dataDir: DATA_DIR, caps: () => cfg.usageCaps, botName: (id) => store.bot(id)?.name, notice: () => {}, log: () => {}, env: {} });
  const route = createUsageCapRoutes({ view: () => gate.view(), botExists: (id) => Boolean(store.bot(id)), knewBot: gone.knew, save });
  const call = async (method: "GET" | "PUT", body?: unknown) => {
    let sent: { status: number; body: any } | undefined;
    await route({
      req: {} as IncomingMessage, res: { setHeader: () => {} } as unknown as ServerResponse, url: new URL("http://localhost/api/usage/caps"), path: "/api/usage/caps", method,
      auth: { kind: "loopback", scopes: ["admin"] } as RequestAuth,
      json: ((_res: ServerResponse, status: number, answer: unknown) => { sent = { status, body: answer }; }) as RouteContext["json"],
      readBody: (async () => body) as RouteContext["readBody"],
    });
    return sent!;
  };
  return { cfg, store, save, call };
}
const onDisk = () => JSON.parse(readFileSync(CONFIG, "utf8")).usageCaps;

describe("the usage cap of a bot that is gone", () => {
  it("goes when the bot is deleted, so the next save of the caps works", async () => {
    const { cfg, store, call } = start();
    const scout = store.createBot({ name: "Scout" });
    const pepper = store.createBot({ name: "Pepper" });
    const caps = { stops: "everything", server: { dailyUsd: 9 }, bots: { [scout.id]: { dailyUsd: 1 }, [pepper.id]: { dailyTokens: 5 } } };
    expect((await call("PUT", caps)).status).toBe(200);

    expect(store.deleteBot(scout.id)).toBe(true);
    const left = { ...caps, bots: { [pepper.id]: { dailyTokens: 5 } } };
    expect(cfg.usageCaps).toEqual(left);
    expect(onDisk()).toEqual(left);
    const view = (await call("GET")).body;
    expect(view.bots).toEqual(left.bots);
    expect(view.caps.map((cap: { id: string }) => cap.id)).toEqual(["server:day:usd", `bot:${pepper.id}:day:tokens`]);

    const next = { stops: view.savedStops, server: view.server, bots: { ...view.bots, [pepper.id]: { dailyTokens: 7 } } };
    expect((await call("PUT", next)).status).toBe(200);
    expect(onDisk().bots).toEqual({ [pepper.id]: { dailyTokens: 7 } });
  });

  it("is dropped from the save of a page opened before the delete, and an id never known is still refused", async () => {
    const { store, call } = start();
    const scout = store.createBot({ name: "Scout" });
    const pepper = store.createBot({ name: "Pepper" });
    await call("PUT", { bots: { [scout.id]: { dailyUsd: 1 } } });
    store.deleteBot(scout.id);
    expect((await call("PUT", { bots: { [scout.id]: { dailyUsd: 1 }, [pepper.id]: { dailyUsd: 2 } } })).status).toBe(200);
    expect(onDisk().bots).toEqual({ [pepper.id]: { dailyUsd: 2 } });
    expect(await call("PUT", { bots: { nobody: { dailyUsd: 1 } } })).toEqual({ status: 404, body: { error: "No such bot: nobody" } });
  });

  it("stays for a linked place's bot that is not here now, through a save of another cap", async () => {
    saveConfig({ usageCaps: { bots: { "link-abc-def": { dailyUsd: 3 } } } });
    const { store, call } = start();
    const pepper = store.createBot({ name: "Pepper" });
    const bots = { "link-abc-def": { dailyUsd: 3 }, [pepper.id]: { dailyUsd: 2 } };
    expect((await call("PUT", { bots })).status).toBe(200);
    expect(onDisk().bots).toEqual(bots);
  });

  it("is removed at start, and the other caps stay", () => {
    const pepper = start().store.createBot({ name: "Pepper" });
    saveConfig({ usageCaps: { stops: "everything", server: { monthlyUsd: 50 }, bots: { ghost: { dailyUsd: 1 }, [pepper.id]: { dailyUsd: 2 }, "link-abc-def": { dailyUsd: 3 } } } });
    const again = start();
    const left = { stops: "everything", server: { monthlyUsd: 50 }, bots: { [pepper.id]: { dailyUsd: 2 }, "link-abc-def": { dailyUsd: 3 } } };
    expect(again.cfg.usageCaps).toEqual(left);
    expect(onDisk()).toEqual(left);
    expect(start().save).not.toHaveBeenCalled();
  });

  it("stays at start when there is no bot list to compare with", () => {
    const pepper = start().store.createBot({ name: "Pepper" });
    const usageCaps = { bots: { [pepper.id]: { dailyUsd: 2 } } };
    saveConfig({ usageCaps });
    rmSync(join(DATA_DIR, "bots.json"));
    expect(start().save).not.toHaveBeenCalled();
    expect(onDisk()).toEqual(usageCaps);
  });

  it("does not stop a delete when the config file cannot be saved", () => {
    const { store, cfg } = start();
    const scout = store.createBot({ name: "Scout" });
    cfg.usageCaps = { bots: { [scout.id]: { dailyUsd: 1 } } };
    writeFileSync(CONFIG, "{ not json");
    const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
    expect(store.deleteBot(scout.id)).toBe(true);
    expect(warned).toHaveBeenCalledWith(expect.stringContaining("usage caps: could not remove"), expect.anything());
    warned.mockRestore();
    expect(readFileSync(CONFIG, "utf8")).toBe("{ not json");
  });
});
