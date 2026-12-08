// GET and POST /api/server/restart: the Restart action of the Power button, for an admin's session only, never loopback (a bot's shell).
import type { IncomingMessage } from "node:http";

import type { AdminActor } from "../admin-activity.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { ServerRestarter } from "../server-restart.ts";
import { PASS, type RouteHandler } from "./table.ts";
import { mayUpdateServer } from "./update-check.ts";

export function createServerRestartRoutes(deps: { restarter: ServerRestarter; actor(auth: RequestAuth, req: IncomingMessage): AdminActor }): RouteHandler {
  return async ({ req, res, path, method, json, auth }) => {
    if (path !== "/api/server/restart" || (method !== "GET" && method !== "POST")) return PASS;
    if (!mayUpdateServer(auth)) return json(res, 403, { error: "Only an admin of this server, signed in, can restart it.", code: "admin_only" });
    if (method === "GET") return json(res, 200, await deps.restarter.status());
    const done = await deps.restarter.request(deps.actor(auth, req));
    return json(res, done.status, done.body);
  };
}
