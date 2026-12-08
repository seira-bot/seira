// GET and POST /api/server/restart: the Restart action of the Power button, for an admin's session only, never loopback (a bot's shell).
import type { IncomingMessage } from "node:http";
import { z } from "zod";

import { SERVER_REQUEST_ID } from "../../shared/server-restart.ts";
import type { AdminActor } from "../admin-activity.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { ServerRestarter } from "../server-restart.ts";
import { PASS, type RouteHandler } from "./table.ts";
import { mayUpdateServer } from "./update-check.ts";

const restartBody = z.object({ id: z.string().regex(SERVER_REQUEST_ID).optional(), interrupt: z.boolean().optional() });

export function createServerRestartRoutes(deps: { restarter: ServerRestarter; actor(auth: RequestAuth, req: IncomingMessage): AdminActor }): RouteHandler {
  return async ({ req, res, path, method, json, auth, readBody }) => {
    if (path !== "/api/server/restart" || (method !== "GET" && method !== "POST")) return PASS;
    if (!mayUpdateServer(auth)) return json(res, 403, { error: "Only an admin of this server, signed in, can restart it.", code: "admin_only" });
    if (method === "GET") return json(res, 200, await deps.restarter.status());
    const body = restartBody.safeParse(await readBody(req, 1024));
    if (!body.success) return json(res, 400, { error: "send {}, or { id, interrupt: true }" });
    const done = await deps.restarter.request(deps.actor(auth, req), body.data);
    return json(res, done.status, done.body);
  };
}
