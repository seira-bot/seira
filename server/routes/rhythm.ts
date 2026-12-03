import type { RhythmView } from "../../shared/briefing.ts";
import type { OwnerRhythm } from "../host/owner-rhythm.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface RhythmRouteDeps {
  isOwner(auth: RequestAuth): boolean;
  rhythm: Pick<OwnerRhythm, "view" | "forget">;
  /** The brief's next time and why. */
  morning(): RhythmView["morning"];
}

/** GET /api/rhythm: what Seira learned of when the owner is around. DELETE /api/rhythm: forget all of it. Only the owner;
 * a place that records no rhythm (a Team Cloud, a hosted workspace) answers 404. */
export function createRhythmRoutes(deps: RhythmRouteDeps): RouteHandler {
  return async ({ res, path, method, auth, json }) => {
    if (path !== "/api/rhythm" || (method !== "GET" && method !== "DELETE")) return PASS;
    if (deps.rhythm.view() === null) return json(res, 404, { error: "Not found" });
    if (!deps.isOwner(auth)) return json(res, 403, { error: "Only the owner can see this" });
    if (method === "DELETE") {
      deps.rhythm.forget();
      return json(res, 200, { ok: true });
    }
    const view = deps.rhythm.view()!, morning = deps.morning();
    return json(res, 200, { ...view, ...(morning ? { morning } : {}) });
  };
}
