import type { BriefingAction } from "../../shared/briefing.ts";
import type { BriefingDeck } from "../host/briefing-deck.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface BriefingRouteDeps {
  isOwner(auth: RequestAuth): boolean;
  /** False on a Team Cloud and a hosted workspace, which have no brief deck. */
  available(): boolean;
  deck: Pick<BriefingDeck, "view" | "apply">;
}

const CARD = /^\/api\/briefing\/cards\/([\w-]{1,80})$/;
const ACTIONS: readonly BriefingAction[] = ["accept", "skip", "later", "undo"];

/** GET /api/briefing: today's deck. POST /api/briefing/cards/:id {action}: accept, skip, later or undo on one card. Only
 * the owner reads or acts; a guest is refused and a place with no brief answers 404. Nothing here starts an AI turn
 * except an accept that the card's own action calls for. */
export function createBriefingRoutes(deps: BriefingRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const card = CARD.exec(path);
    const read = method === "GET" && path === "/api/briefing";
    if (!read && !(method === "POST" && card)) return PASS;
    if (!deps.available()) return json(res, 404, { error: "Not found" });
    if (!deps.isOwner(auth)) return json(res, 403, { error: "Only the owner can use the brief" });
    if (read) return json(res, 200, deps.deck.view());
    const body: unknown = await readBody(req, 1024);
    const action = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>).action : undefined;
    if (typeof action !== "string" || !ACTIONS.includes(action as BriefingAction)) return json(res, 400, { error: "Unknown action" });
    const reply = await deps.deck.apply(card![1]!, action as BriefingAction);
    return json(res, reply.status, reply.body);
  };
}
