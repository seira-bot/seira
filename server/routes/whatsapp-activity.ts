// What bots did with one linked WhatsApp number: GET numbers/:id/activity, the newest first. Security invariants: only the
// owner of this server gets here, no answer may be cached, and an answer has times and bot ids only.
import type { WhatsAppHost } from "../whatsapp/host.ts";
import { PASS, type RouteHandler } from "./table.ts";
import { ownerRefusal, type WhatsAppOwnerGate } from "./whatsapp-links.ts";

export interface WhatsAppActivityRouteDeps extends WhatsAppOwnerGate {
  host: Pick<WhatsAppHost, "activity">;
}

const ACTIVITY = /^\/api\/whatsapp\/numbers\/([A-Za-z0-9_-]{1,64})\/activity$/u;

export function createWhatsAppActivityRoutes({ host, ...gate }: WhatsAppActivityRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json }) => {
    const numberId = ACTIVITY.exec(path)?.[1];
    if (numberId === undefined) return PASS;
    req.resume();
    res.setHeader("cache-control", "no-store");
    const refused = ownerRefusal(gate, auth);
    if (refused) return void json(res, refused.status, { error: refused.error, code: refused.code });
    if (method !== "GET") return void json(res, 405, { error: "method not allowed", code: "bad_method" });
    const lines = host.activity(numberId);
    if (lines === "no_number") return void json(res, 404, { error: "No such number.", code: "no_number" });
    if (lines === "not_running") return void json(res, 409, { error: "WhatsApp is not running.", code: "not_running" });
    return void json(res, 200, { lines });
  };
}
