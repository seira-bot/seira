import { rmSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { addsBackupModel, checkedBackupModels } from "../bot-backup-models.ts";
import { DATA_DIR } from "../config.ts";
import type { RequestAuth } from "../request-auth.ts";
import { Store, type BotRecord } from "../store.ts";
import { createBotSettingsRoutes, type BotSettingsRouteDeps } from "./bot-settings.ts";
import type { RouteContext } from "./table.ts";

const registry = { get: (id: string) => (["claude", "codex"].includes(id) ? {} : null) } as unknown as BotSettingsRouteDeps["registry"];
const on = (instanceId: string, model: string) => ({ instanceId, model });

beforeEach(() => rmSync(DATA_DIR, { recursive: true, force: true }));

describe("backup models", () => {
  it("takes five, trims names, and tells engines with the same model name apart", () => {
    const five = ["a", "b", "c", "d", "e"].map((model) => on("claude", model));
    expect(checkedBackupModels(five, registry)).toEqual({ ok: true, chain: five });
    expect(checkedBackupModels([on("claude", " a "), on("codex", "a"), on("claude", "a")], registry)).toEqual({ ok: true, chain: [on("claude", "a"), on("codex", "a")] });
    for (const bad of [on("claude", "  "), on("claude", "m".repeat(501)), on("../claude", "a")]) expect(checkedBackupModels([bad], registry)).toMatchObject({ ok: false, error: expect.stringContaining("up to five") });
  });

  it("counts the same model name on another engine as a new backup, and a new order as none", () => {
    expect(addsBackupModel([on("claude", "a")], [on("codex", "a")])).toBe(true);
    expect(addsBackupModel([on("claude", "a"), on("codex", "a")], [on("codex", "a"), on("claude", "a")])).toBe(false);
    expect(addsBackupModel(undefined, [])).toBe(false);
  });
});

describe("PATCH /api/bots/:id/model with backups and the prompt cache", () => {
  function fixture(extra: Partial<BotSettingsRouteDeps> = {}) {
    const store = new Store(() => on("claude", "a"));
    const bot = store.createBot({ name: "Scout" });
    const refresh = vi.fn();
    const handler = createBotSettingsRoutes({
      store, registry, sessions: { isLive: () => true }, cacheKeepWarm: { refresh }, desktopManaged: false,
      wireBot: (record: BotRecord) => record, activeGroupTurnForBot: () => null, threadBusy: () => false,
      requestedTaskBot: () => store.bot(bot.id), supportsApprovalMode: () => true, engineSwitchNeedsAsk: () => false,
      checkedModelSelection: (raw: any) => (raw.model === "missing" ? { ok: false, status: 400, error: "unknown model" } : { ok: true, selection: raw }),
      ...extra,
    } as unknown as BotSettingsRouteDeps);
    const patch = async (body: unknown, auth: unknown = { kind: "loopback", scopes: ["client", "admin"] }) => {
      const sent: number[] = [];
      const path = `/api/bots/${bot.id}/model`;
      await handler({
        req: { headers: {} } as IncomingMessage, res: {} as ServerResponse, url: new URL(path, "http://localhost"), path, method: "PATCH", auth: auth as RequestAuth,
        json: ((_res: ServerResponse, status: number) => { sent.push(status); }) as RouteContext["json"], readBody: (async () => body) as RouteContext["readBody"],
      });
      expect(sent).toHaveLength(1);
      return sent[0];
    };
    return { store, bot, refresh, patch };
  }

  it("holds a local script's new backup while a bot works in a group, except under the desktop app", async () => {
    const working = { activeGroupTurnForBot: (() => ({ group: {}, threadId: "t" })) as unknown as BotSettingsRouteDeps["activeGroupTurnForBot"] };
    const server = fixture(working);
    expect(await server.patch({ fallback: [on("codex", "b")] })).toBe(409);
    expect(server.store.bot(server.bot.id)?.fallback).toBeUndefined();
    expect(await fixture({ ...working, desktopManaged: true }).patch({ fallback: [on("codex", "b")] })).toBe(200);
  });

  it("applies a new cache choice at once, and only then", async () => {
    const { patch, refresh } = fixture();
    expect(await patch({ fallback: [] })).toBe(200);
    expect(await patch({ cacheKeepWarm: "yes" })).toBe(400);
    expect(refresh).not.toHaveBeenCalled();
    expect(await patch({ cacheKeepWarm: true })).toBe(200);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(await patch({ ...on("claude", "b"), cacheKeepWarm: null })).toBe(200);
    expect(refresh).toHaveBeenCalledTimes(2);
  });

  it("logs a local script's new backup only when it is saved", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      const { patch } = fixture();
      expect(await patch({ ...on("claude", "missing"), fallback: [on("codex", "b")] })).toBe(400);
      expect(warn).not.toHaveBeenCalled();
      expect(await patch({ fallback: [on("codex", "b")] })).toBe(200);
      expect(warn).toHaveBeenCalledTimes(1);
    } finally { warn.mockRestore(); }
  });

  it("refuses a session without the admin scope and one that has ended, and takes a proven companion phone", async () => {
    const session = { kind: "session", session: { id: "s" }, via: "bearer" };
    const ended = fixture({ sessions: { isLive: () => false } });
    const live = fixture({ desktopManaged: true });
    for (const body of [{ fallback: [on("codex", "b")] }, { cacheKeepWarm: true }]) {
      expect(await live.patch(body, { ...session, scopes: ["client"] })).toBe(403);
      expect(await ended.patch(body, { ...session, scopes: ["client", "admin"] })).toBe(401);
      expect(await live.patch(body, { kind: "loopback", scopes: ["client", "admin"], companionDevice: "phone" })).toBe(200);
    }
    expect(ended.store.bot(ended.bot.id)?.fallback).toBeUndefined();
  });
});
