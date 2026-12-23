// Security: sizes of a bot go only to someone who may manage it (the owner, an admin, or on a Team Cloud a member who
// can edit it) and who sees it; the report names bots and byte counts, never a path. The same people clear a bot's chat
// history, each only the conversations they may delete one by one. A caller of service trust (a bot's process there) never does.
import { HISTORY_AGES, type StorageReport } from "../../shared/storage-report.ts";
import type { createClearHistory, MayClear } from "../clear-history.ts";
import { ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import type { StorageBot } from "../storage-report.ts";
import { userError } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

const HISTORY = "/api/storage/history", CLEAR = "/api/storage/history/clear";
const DAY_MS = 24 * 60 * 60 * 1000;
const ONE_BOT = /^\/api\/bots\/([\w-]+)\/storage$/;

export interface StorageRouteDeps {
  bots(): readonly StorageBot[];
  sees(auth: RequestAuth, botId: string): boolean;
  mayManage(auth: RequestAuth, botId: string): boolean;
  measure(bots: readonly StorageBot[]): Promise<StorageReport>;
  history: Pick<ReturnType<typeof createClearHistory>, "preview" | "clear">;
  mayClear(auth: RequestAuth): MayClear;
  now?(): number;
}

/** GET /api/storage (every bot the viewer manages), GET /api/bots/:id/storage (one bot), GET /api/storage/history
 * (`bot`, `days`: what a clear would remove) and POST /api/storage/history/clear (`{bot?, before}`). */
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
      if (typeof body.before !== "number" || !Number.isSafeInteger(body.before) || body.before <= 0 || body.before > now()) return json(res, 400, { error: "before must be the time the preview gave" });
      const botIds = historyBots(auth, body.bot);
      if (!Array.isArray(botIds)) return json(res, botIds.status, botIds.error);
      const cleared = await deps.history.clear({ botIds, before: body.before, may: deps.mayClear(auth) });
      return cleared ? json(res, 200, cleared) : json(res, 409, { error: "Seira is already clearing chat history. Try again when it finishes." });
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
