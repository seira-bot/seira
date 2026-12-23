import type { IncomingMessage } from "node:http";

import type { AdminActionRow } from "../admin-activity.ts";
import type { EstateConnection } from "../pages/estate-connection.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

export const ESTATE_CONNECTION_PATH = "/api/estates/connection";

const REFUSED = {
  unavailable: { status: 503, error: "The Estates service isn't available right now. Try again in a few minutes." },
  connected: { status: 409, error: "This server is already connected. Disconnect it first." },
  replaced: { status: 409, error: "This request was replaced or stopped. Start again." },
} as const;

/** Security: a request without a session is refused, and so is a script token. Under owner trust a local process still
 * counts as the owner; service trust is the setting for a shared server. */
export const signedInAdmin = (auth: RequestAuth): auth is Extract<RequestAuth, { kind: "session" }> => auth.kind === "session" && !auth.session.token && auth.scopes.includes("admin");

export interface EstateConnectionRouteDeps {
  /** Null where the server is not a self-hosted one. */
  connection: EstateConnection | null;
  /** The session is live and has the admin scope now. */
  adminSession(sessionId: string): boolean;
  audit(auth: RequestAuth, req: IncomingMessage, row: Omit<AdminActionRow, "at" | "actor">): void;
}

export function createEstateConnectionRoutes(deps: EstateConnectionRouteDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json }) => {
    const { connection } = deps;
    if (path !== ESTATE_CONNECTION_PATH || !connection || !["GET", "POST", "DELETE"].includes(method)) return PASS;
    res.setHeader("cache-control", "no-store");
    if (!signedInAdmin(auth)) {
      return json(res, 403, { error: "Only an admin who is signed in to this server can connect or disconnect Estates." });
    }
    const sessionId = auth.session.id;
    if (method === "GET") return json(res, 200, connection.status(sessionId));
    if (method === "DELETE") {
      const { revoked } = await connection.disconnect();
      deps.audit(auth, req, { category: "config", action: "estates.disconnect", target: { kind: "settings" } });
      return json(res, 200, { ...connection.status(sessionId), revoked });
    }
    const started = await connection.start({ sessionId, stillAdmin: () => deps.adminSession(sessionId) });
    if ("refused" in started) {
      const { status, error } = REFUSED[started.refused];
      return json(res, status, { error });
    }
    deps.audit(auth, req, { category: "config", action: "estates.request", target: { kind: "settings" } });
    return json(res, 200, started);
  };
}
