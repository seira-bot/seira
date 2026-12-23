// POST /api/instances/command-code-accounts, body { displayName }: another Command Code account, signed out until its key
// is pasted (auth/start, auth/complete).
import { createClaudeAccountSchema } from "../claude-accounts.ts";
import { newCommandCodeAccountId } from "../drivers/acp/command-code-accounts.ts";
import type { AntigravityAccountRouteDeps } from "./antigravity-accounts.ts";
import { PASS, type RouteHandler } from "./table.ts";

const addAccount = createClaudeAccountSchema.pick({ displayName: true });

export function createCommandCodeAccountRoutes(deps: AntigravityAccountRouteDeps & { everyBotBoxed(): boolean }): RouteHandler {
  return async ({ req, res, path, method, json, readBody }) => {
    if (method !== "POST" || path !== "/api/instances/command-code-accounts") return PASS;
    if (!String(req.headers["content-type"] ?? "").toLowerCase().startsWith("application/json")) return json(res, 415, { error: "content-type must be application/json" });
    const parsed = addAccount.safeParse(await readBody(req, 8192));
    if (!parsed.success) return json(res, 400, { error: "Enter an account name (up to 80 characters)." });
    // Security: without a box around every bot, any bot's shell could read the added account's key.
    if (!deps.everyBotBoxed()) return json(res, 409, { error: "More Command Code accounts need every bot to run in Seira's protected box, which is off on this server." });
    const answered = deps.exclusive(async () => {
      const instances = deps.instances();
      const cli = Object.values(instances).filter((entry) => entry.driver === "commandCodeAgent")
        .map((entry) => (entry.config as { cli?: unknown } | undefined)?.cli).find((one) => typeof one === "string" && one);
      const instanceId = newCommandCodeAccountId();
      instances[instanceId] = { driver: "commandCodeAgent", displayName: parsed.data.displayName, ...(cli ? { config: { cli } } : {}) };
      await deps.persist(instanceId, instances);
      return json(res, 201, { instanceId, instances: await deps.describe() });
    });
    if (!answered) return json(res, 409, { error: "provider settings are already being updated" });
    return answered;
  };
}
