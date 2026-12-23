// The owner hand-off's two routes: the signed request, before the session gate because the signature is the credential,
// and the owner's own switch behind it.
import type { IncomingMessage, ServerResponse } from "node:http";

import type { AdminActionRow } from "../admin-activity.ts";
import { CLOUD_PAIRING_PATH, readSignedBody } from "../cloud-home.ts";
import { readCloudSigned } from "../cloud-signed-headers.ts";
import { json } from "../harness/http.ts";
import type { OwnerHandoff } from "../owner-handoff.ts";
import { requestOrigin, requestSource, type RequestAuth } from "../request-auth.ts";
import { signedInAdmin } from "./estate-connection.ts";
import { PASS, type RouteHandler } from "./table.ts";

export const OWNER_HANDOFF_PATH = "/api/owner-handoff";

/** True when the request was the signed one and has been answered. A server without a key answers as one that never had this. */
export function createOwnerHandoffSigned(handoff: Pick<OwnerHandoff, "signed" | "status"> | null) {
  return async ({ req, res, path, method }: { req: IncomingMessage; res: ServerResponse; path: string; method: string }): Promise<boolean> => {
    if (path !== CLOUD_PAIRING_PATH || !handoff || !handoff.status().key) return false;
    res.setHeader("cache-control", "no-store");
    if (method !== "POST") { json(res, 405, { error: "method_not_allowed" }); return true; }
    if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) { json(res, 415, { error: "send the request as JSON (content-type: application/json)" }); return true; }
    const header = (name: string) => { const value = req.headers[name]; return typeof value === "string" ? value : undefined; };
    const { timestamp, nonce, signature } = readCloudSigned(header);
    const answer = handoff.signed({ timestamp, nonce, signature, body: await readSignedBody(req), source: requestSource(req), origin: requestOrigin(req) });
    if (!answer) return false;
    json(res, answer.status, answer.body);
    return true;
  };
}

export interface OwnerHandoffRouteDeps {
  /** Null where the server is not a self-hosted one. */
  handoff: Pick<OwnerHandoff, "status" | "ownerEmail" | "turnOn" | "turnOff"> | null;
  /** The one person of a server that only one person signs in to (own-home.ts). */
  ownHome: { owner(auth: RequestAuth): boolean; ownServer(): { admin: string | null } | null };
  audit(auth: RequestAuth, req: IncomingMessage, row: Omit<AdminActionRow, "at" | "actor">): void;
}

export function createOwnerHandoffRoutes({ handoff, ownHome, audit }: OwnerHandoffRouteDeps): RouteHandler {
  /** Security: another admin of this server is not the owner in the record, and a device without an address is the
   * owner's only where nobody else signs in: no address is on the sign-in list, or only the owner's. */
  const isOwner = (auth: RequestAuth, email: string): boolean => {
    if (!signedInAdmin(auth)) return false;
    const same = (address: string) => address.trim().toLowerCase() === email.toLowerCase();
    const own = auth.session.email ?? auth.session.owner;
    if (own) return same(own);
    const server = ownHome.ownServer();
    return server !== null && ownHome.owner(auth) && (server.admin === null || same(server.admin));
  };
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== OWNER_HANDOFF_PATH || !handoff || !["GET", "POST"].includes(method)) return PASS;
    res.setHeader("cache-control", "no-store");
    if (!signedInAdmin(auth)) return json(res, 403, { error: "Only an admin who is signed in to this server can see this." });
    if (method === "GET") return json(res, 200, handoff.status());
    const body = await readBody(req) as { on?: unknown; acceptBotsOutsideBox?: unknown; forKey?: unknown } | null;
    if (typeof body?.on !== "boolean" || (body.acceptBotsOutsideBox !== undefined && typeof body.acceptBotsOutsideBox !== "boolean") || (body.forKey !== undefined && typeof body.forKey !== "string")) {
      return json(res, 400, { error: "Send on: true or false." });
    }
    // Security: read after the body, which can take its time: the key and its owner may have been replaced meanwhile.
    const email = handoff.ownerEmail();
    if (!email) return json(res, 409, { error: "This server has no hand-off key." });
    if (body.on && !isOwner(auth, email)) return json(res, 403, { error: "Only the owner can turn this on. Sign in to this server as the owner first." });
    if (body.on && body.forKey !== undefined) {
      const now = handoff.status();
      if (!now.key || now.keyId !== body.forKey) return json(res, 409, { error: "The hand-off key changed in the meantime. Look at it again." });
    }
    const status = body.on ? handoff.turnOn({ acceptBotsOutsideBox: body.acceptBotsOutsideBox === true }) : handoff.turnOff();
    audit(auth, req, { category: "config", action: !body.on ? "owner-handoff.off" : status.key && status.ready && !status.everyBotBoxed ? "owner-handoff.on-outside-box" : "owner-handoff.on", target: { kind: "settings" } });
    return json(res, 200, status);
  };
}
