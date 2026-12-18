// Security: sizes of a bot go only to someone who may manage it (the owner, an admin, or on a Team Cloud a member who
// can edit it) and who sees it; the report names bots and byte counts, never a path.
import type { StorageReport } from "../../shared/storage-report.ts";
import { ownerOrAdmin, type RequestAuth } from "../request-auth.ts";
import type { StorageBot } from "../storage-report.ts";
import { userError } from "../user-errors.ts";
import { PASS, type RouteHandler } from "./table.ts";

const ONE_BOT = /^\/api\/bots\/([\w-]+)\/storage$/;

export interface StorageRouteDeps {
  bots(): readonly StorageBot[];
  sees(auth: RequestAuth, botId: string): boolean;
  mayManage(auth: RequestAuth, botId: string): boolean;
  measure(bots: readonly StorageBot[]): Promise<StorageReport>;
}

/** GET /api/storage (every bot the viewer manages) and GET /api/bots/:id/storage (one bot). */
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

  return async ({ res, path, method, auth, json }) => {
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
