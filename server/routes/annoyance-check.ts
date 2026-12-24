// The owner's check of annoyed messages with the decision model: what it would send and cost, start, stop and progress.
import type { AnnoyanceCheck } from "../annoyance-check.ts";
import type { AnnoyanceRecord } from "../annoyance-record.ts";
import type { RequestAuth } from "../request-auth.ts";
import { flushUsageLedger, parseUsageRange } from "../usage-ledger.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface AnnoyanceCheckRouteDeps {
  dataDir: string;
  check: Pick<AnnoyanceCheck, "state" | "quote" | "start" | "stop">;
  record: Pick<AnnoyanceRecord, "flush">;
  /** Security invariant: the same proof that counts the owner's messages; nobody else sees, starts or stops a check. */
  owner(auth: RequestAuth): boolean;
}

const REFUSED = { running: "A check is already running", expired: "This quote is no longer open", changed: "The decision model changed after this quote" } as const;

export function createAnnoyanceCheckRoutes(deps: AnnoyanceCheckRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const quoting = path === "/api/usage/annoyance/quote" && method === "POST";
    if (!quoting && !(path === "/api/usage/annoyance/check" && (method === "GET" || method === "POST" || method === "DELETE"))) return PASS;
    if (!deps.owner(auth)) return json(res, 403, { error: "Only the owner can see this" });
    res.setHeader("cache-control", "no-store");
    if (method === "GET") return json(res, 200, deps.check.state());
    if (method === "DELETE") { deps.check.stop(); return json(res, 200, deps.check.state()); }
    const body: unknown = await readBody(req, 1024);
    const input = body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
    if (quoting) {
      const range = typeof input.from === "string" && typeof input.to === "string" ? parseUsageRange(input.from, input.to) : null;
      if (!range) return json(res, 400, { error: "from and to must be YYYY-MM-DD, from no later than to, at most a year apart" });
      await Promise.all([flushUsageLedger(deps.dataDir), deps.record.flush()]);
      const result = await deps.check.quote(range);
      return result.ok ? json(res, 200, { quote: result.quote }) : json(res, 409, { error: "No decision model can check these messages", missing: result.missing });
    }
    if (typeof input.quote !== "string" || !input.quote) return json(res, 400, { error: "quote is required" });
    const started = deps.check.start(input.quote);
    return started === "started" ? json(res, 202, deps.check.state()) : json(res, 409, { error: REFUSED[started], reason: started });
  };
}
