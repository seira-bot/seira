// How far WhatsApp is with the older messages of the linked numbers: GET imports, and DELETE numbers/:id/import, which
// closes the card of one. Security invariants: only the owner of this server gets here, and an answer has counts only: no
// message, no name and no phone number.
import type { WhatsAppHost } from "../whatsapp/host.ts";
import { PASS, type RouteHandler } from "./table.ts";
import { ownerRefusal, type WhatsAppOwnerGate } from "./whatsapp-links.ts";

export interface WhatsAppImportRouteDeps extends WhatsAppOwnerGate {
  host: Pick<WhatsAppHost, "imports">;
}

const IMPORTS = "/api/whatsapp/imports";
const IMPORT = /^\/api\/whatsapp\/numbers\/([A-Za-z0-9_-]{1,64})\/import$/u;

export function createWhatsAppImportRoutes({ host, ...gate }: WhatsAppImportRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json }) => {
    const numberId = IMPORT.exec(path)?.[1];
    if (path !== IMPORTS && numberId === undefined) return PASS;
    req.resume();
    res.setHeader("cache-control", "no-store");
    const refused = ownerRefusal(gate, auth);
    if (refused) return void json(res, refused.status, { error: refused.error, code: refused.code });
    if (method !== (numberId === undefined ? "GET" : "DELETE")) return void json(res, 405, { error: "method not allowed", code: "bad_method" });
    const imports = host.imports();
    if (numberId === undefined) return void json(res, 200, { imports: imports?.list() ?? [] });
    if (!imports) return void json(res, 409, { error: "WhatsApp is not running.", code: "not_running" });
    return void (imports.close(numberId) ? json(res, 200, { ok: true }) : json(res, 404, { error: "No such import.", code: "no_import" }));
  };
}
