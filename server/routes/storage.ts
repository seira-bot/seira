// Security: sizes of a bot go only to someone who may manage it (the owner, an admin, or on a Team Cloud a member who
// can edit it) and who sees it; the report names bots and byte counts, never a path. The same people clear a bot's chat
// history, each only the conversations they may delete one by one. A caller of service trust (a bot's process there) never does.
import { CLEANUP_AGES, HISTORY_AGES, type SpaceFreed, type StorageReport } from "../../shared/storage-report.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import type { ClearBotRequest, createClearBot } from "../clear-bot.ts";
import { DAY_MS, type createClearHistory, type MayClear } from "../clear-history.ts";
import { ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import type { StorageBot } from "../storage-report.ts";
import { userError } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

const HISTORY = "/api/storage/history", CLEAR = "/api/storage/history/clear", CLEANUP = "/api/storage/cleanup", BOT = "/api/storage/bot", CLEAR_BOT = "/api/storage/bot/clear", CLEAR_TMP = "/api/storage/tmp/clear";
const ONE_BOT = /^\/api\/bots\/([\w-]+)\/storage$/;

export interface StorageRouteDeps {
  bots(): readonly StorageBot[];
  sees(auth: RequestAuth, botId: string): boolean;
  mayManage(auth: RequestAuth, botId: string): boolean;
  measure(bots: readonly StorageBot[]): Promise<StorageReport>;
  history: Pick<ReturnType<typeof createClearHistory>, "preview" | "clear" | "previewCleanup">;
  mayClear(auth: RequestAuth): MayClear;
  /** What the automatic cleanup may take, whoever asks. */
  mayCleanUp: MayClear;
  everything: Pick<ReturnType<typeof createClearBot>, "preview" | "clear">;
  /** Why this person may not delete the bot: whoever may not do that may not empty it either. */
  deleteRefusal(auth: RequestAuth, botId: string): string | null;
  mayLayer(auth: RequestAuth): (layer: string) => boolean;
  asOwner?(auth: RequestAuth, botId: string): ClearBotRequest["asOwner"];
  record?(auth: RequestAuth, row: Omit<AdminActionRow, "at" | "actor">): void;
  /** Deletes the temporary files that no running work uses. */
  freeTmp(): Promise<SpaceFreed>;
  now?(): number;
}

/** GET /api/storage (every bot the viewer manages), GET /api/bots/:id/storage (one bot), GET /api/storage/history
 *
 * (`bot`, `days`: what a clear would remove) and POST /api/storage/history/clear (`{bot, before}`), GET /api/storage/cleanup
 * (`days`: what the automatic cleanup would take now), GET /api/storage/bot (`bot`) and POST /api/storage/bot/clear
 * (`{bot, before, name}`): everything of one bot, memory and skills too. POST /api/storage/tmp/clear: old temporary files. */
export function createStorageRoutes(deps: StorageRouteDeps): RouteHandler {
  const running = new Map<string, Promise<StorageReport>>();
  const measure = (bots: readonly StorageBot[]) => {
    const key = bots.map((bot) => bot.id).sort().join(" ");
    const known = running.get(key);
    if (known) return known;
    const started = deps.measure(bots).finally(() => running.delete(key));
    running.set(key, started);
    return started;
  };

  const now = deps.now ?? Date.now;
  const isPast = (time: unknown): time is number => typeof time === "number" && Number.isSafeInteger(time) && time > 0 && time <= now();
  /** The bots a clear covers for this caller, or the refusal. */
  const historyBots = (auth: RequestAuth, botId: string | null): string[] | { status: number; error: unknown } => {
    if (auth.kind === "loopback" && auth.trust === "service") return { status: 403, error: { error: "not allowed" } };
    if (botId === null) {
      if (!ownerOrAdmin(auth)) return { status: 403, error: { error: "Only the owner or an admin can clear every bot's chat history." } };
      return deps.bots().filter((bot) => deps.sees(auth, bot.id) && deps.mayManage(auth, bot.id)).map((bot) => bot.id);
    }
    const bot = deps.bots().find((candidate) => candidate.id === botId);
    if (!bot || !deps.sees(auth, bot.id)) return { status: 404, error: userError("serverError.bot.missing") };
    if (!deps.mayManage(auth, bot.id)) return { status: 403, error: { error: `Only people who can edit ${bot.name} can clear its chat history.` } };
    return [bot.id];
  };

  const everythingOf = (auth: RequestAuth, botId: string, before: number): ClearBotRequest => {
    const asOwner = deps.asOwner?.(auth, botId);
    return { botId, before, may: deps.mayClear(auth), mayLayer: deps.mayLayer(auth), ...(asOwner ? { asOwner } : {}) };
  };
  /** The bot this caller may empty, or the refusal. */
  const wholeBot = (auth: RequestAuth, botId: string): StorageBot | { status: number; error: unknown } => {
    const botIds = historyBots(auth, botId);
    if (!Array.isArray(botIds)) return botIds;
    const refusal = deps.deleteRefusal(auth, botId);
    return refusal ? { status: 403, error: { error: refusal } } : deps.bots().find((bot) => bot.id === botId)!;
  };

  return async ({ req, res, url, path, method, auth, json, readBody }) => {
    if (path === HISTORY) {
      if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      const days = url.searchParams.get("days");
      if (days !== null && !HISTORY_AGES.some((age) => String(age) === days)) return json(res, 400, { error: `days must be one of ${HISTORY_AGES.join(", ")}` });
      const botIds = historyBots(auth, url.searchParams.get("bot"));
      if (!Array.isArray(botIds)) return json(res, botIds.status, botIds.error);
      return json(res, 200, await deps.history.preview({ botIds, before: now() - Number(days ?? 0) * DAY_MS, may: deps.mayClear(auth) }));
    }
    if (path === CLEAR) {
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      const body = await readBody(req) as { bot?: unknown; before?: unknown } | null;
      // Both spelled out, so a request that lost its bot or its age never clears more than was confirmed.
      if (!body || (body.bot !== null && typeof body.bot !== "string")) return json(res, 400, { error: "bot must be a bot id, or null for every bot" });
      if (!isPast(body.before)) return json(res, 400, { error: "before must be the time the preview gave" });
      const botIds = historyBots(auth, body.bot);
      if (!Array.isArray(botIds)) return json(res, botIds.status, botIds.error);
      const cleared = await deps.history.clear({ botIds, before: body.before, may: deps.mayClear(auth) });
      return cleared ? json(res, 200, cleared) : json(res, 409, { error: "Seira is already clearing chat history. Try again when it finishes." });
    }
    if (path === CLEANUP) {
      if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      if (!ownerOrAdmin(auth)) return json(res, 403, { error: "Only the owner or an admin can set up the cleanup." });
      const age = CLEANUP_AGES.find((days) => String(days) === url.searchParams.get("days"));
      if (!age) return json(res, 400, { error: `days must be one of ${CLEANUP_AGES.join(", ")}` });
      return json(res, 200, await deps.history.previewCleanup(age, deps.mayCleanUp));
    }
    if (path === BOT) {
      if (method !== "GET") return json(res, 405, { error: "method not allowed" });
      const bot = wholeBot(auth, url.searchParams.get("bot") ?? "");
      if ("status" in bot) return json(res, bot.status, bot.error);
      return json(res, 200, await deps.everything.preview(everythingOf(auth, bot.id, now())));
    }
    if (path === CLEAR_BOT) {
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      const body = await readBody(req) as { bot?: unknown; before?: unknown; name?: unknown } | null;
      if (!body || typeof body.bot !== "string") return json(res, 400, { error: "bot must be a bot id" });
      if (!isPast(body.before)) return json(res, 400, { error: "before must be the time the preview gave" });
      const bot = wholeBot(auth, body.bot);
      if ("status" in bot) return json(res, bot.status, bot.error);
      // The name the person typed: a request that lost track of its bot empties none.
      if (typeof body.name !== "string" || body.name.trim() !== bot.name.trim()) return json(res, 400, { error: "name must be the bot's name" });
      const record = (changed: string[]) => deps.record?.(auth, { category: "bot", action: "bot.clear", target: { kind: "bot", id: bot.id, name: bot.name }, changed });
      const cleared = await deps.everything.clear(everythingOf(auth, bot.id, body.before)).catch((error: unknown) => { record(["conversations"]); throw error; });
      if ("refused" in cleared) return json(res, 409, { error: cleared.refused });
      record(["conversations", ...(cleared.memory === "kept" ? [] : ["memory", "skills"])]);
      return json(res, 200, cleared);
    }
    if (path === CLEAR_TMP) {
      if (method !== "POST") return json(res, 405, { error: "method not allowed" });
      if (!ownerOrAdmin(auth)) return json(res, 403, { error: "Only the owner or an admin can free up temporary files." });
      return json(res, 200, await deps.freeTmp());
    }
    const one = ONE_BOT.exec(path);
    if (path !== "/api/storage" && !one) return PASS;
    if (method !== "GET") return json(res, 405, { error: "method not allowed" });
    if (!one) {
      if (!ownerOrAdmin(auth)) return json(res, 403, { error: "Only the owner or an admin can see storage." });
      return json(res, 200, await measure(deps.bots().filter((bot) => deps.sees(auth, bot.id) && deps.mayManage(auth, bot.id))));
    }
    const bot = deps.bots().find((candidate) => candidate.id === one[1]);
    if (!bot || !deps.sees(auth, bot.id)) return json(res, 404, userError("serverError.bot.missing"));
    if (!deps.mayManage(auth, bot.id)) return json(res, 403, { error: `Only people who can edit ${bot.name} can see its storage.` });
    const report = await measure([bot]);
    return json(res, 200, { bot: report.bots[0] ?? null });
  };
}
