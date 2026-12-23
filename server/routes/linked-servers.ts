// The admin's routes for links to servers of other owners (server/host/linked-servers.ts): the list, a new invite, the
// use of another server's invite, a new link to an A2A agent, a new token for it or for a relayed link, what a link
// exposes and at which approval cap, and its removal. The linked servers' and A2A agents' own requests reach the manager
// before sign-in and never come here.
//
// Security invariant: each route here answers an admin only.
import type { IncomingMessage } from "node:http";
import { z } from "zod";

import type { AdminActor } from "../admin-activity.ts";
import { LinkedServerError, type InviteRefusal, type LinkedServers } from "../host/linked-servers.ts";
import { URL_MAX } from "../host/a2a-peers-store.ts";
import { APPROVAL_CAPS, botIdSchema } from "../host/linked-servers-store.ts";
import type { RequestAuth } from "../request-auth.ts";
import { PASS, type RouteHandler } from "./table.ts";

const BASE = "/api/linked-servers";
const INVITES = `${BASE}/invites`;
const JOIN = `${BASE}/join`;
const A2A = `${BASE}/a2a`;
const ONE = /^\/api\/linked-servers\/([0-9a-f]{16})$/u;
const TOKEN = /^\/api\/linked-servers\/([0-9a-f]{16})\/token$/u;

const ADMIN_ONLY = "Only an admin can manage links to another Seira.";
const NOT_HERE = "That link is not here.";
const NOT_A_BOT = "One of those bots is not here.";

const NO_INVITE: Record<InviteRefusal, string> = {
  full: "This Seira already has as many links as it can keep. Remove one first.",
  no_address: "Another Seira cannot reach this one. Give it a secure public address first.",
  no_relay: "Seira Relay is not connected on this Seira, so it cannot carry a link. Start it with seira serve --relay first.",
  relay_full: "This Seira already carries as many links through Seira Relay as it can. Remove one first, or use a public address.",
  relay_invite_open: "An invite through Seira Relay is still open. Use it, or wait until it expires.",
};

const inviteBody = z.object({ relay: z.boolean().optional() }).strict();
const joinBody = z.object({ invite: z.string().min(1).max(4_096) }).strict();
const exposed = z.array(botIdSchema).max(500);
const name = z.string().max(1_000);
const url = z.string().max(URL_MAX);
const token = z.string().min(1).max(4_096);
const addBody = z.object({ name, url: url.optional(), token: token.optional(), inbound: z.boolean(), exposed: exposed.optional(), cap: z.enum(APPROVAL_CAPS).optional() }).strict();
const updateBody = z.object({
  exposed: exposed.optional(), cap: z.enum(APPROVAL_CAPS).optional(),
  name: name.optional(), url: url.nullable().optional(), token: token.nullable().optional(), inbound: z.literal(false).optional(),
}).strict();

export interface LinkedServerRouteDeps {
  /** Without `addA2a` and `rotateA2a`, the routes for A2A agents are not here. */
  manager: Pick<LinkedServers, "list" | "relayReady" | "invite" | "join" | "update" | "remove"> & Partial<Pick<LinkedServers, "addA2a" | "rotateA2a" | "renew">>;
  /** Whether a bot of this server has this id. */
  knownBot(id: string): boolean;
  /** Who did it, for the activity record. */
  actor(auth: RequestAuth, req: IncomingMessage): AdminActor;
}

export function createLinkedServerRoutes(deps: LinkedServerRouteDeps): RouteHandler {
  const { manager } = deps;
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const id = ONE.exec(path)?.[1];
    const tokenOf = TOKEN.exec(path)?.[1];
    const { addA2a, rotateA2a } = manager;
    const known = (path === BASE && method === "GET") || ((path === INVITES || path === JOIN) && method === "POST")
      || (id !== undefined && (method === "PATCH" || method === "DELETE"))
      || (method === "POST" && ((path === A2A && addA2a !== undefined) || (tokenOf !== undefined && rotateA2a !== undefined)));
    if (!known) return PASS;
    res.setHeader("cache-control", "no-store");
    if (!auth.scopes.includes("admin")) { req.resume(); return json(res, 403, { error: ADMIN_ONLY }); }
    const actor = deps.actor(auth, req);

    if (path === BASE) return json(res, 200, { servers: manager.list(), relay: manager.relayReady() });

    try {
      if (path === INVITES) {
        const body = inviteBody.safeParse(await readBody(req, 1_024));
        if (!body.success) return json(res, 400, { error: "Send nothing, or { \"relay\": true } for an invite through Seira Relay." });
        const made = manager.invite(actor, body.data);
        return "error" in made ? json(res, 409, { error: NO_INVITE[made.error] }) : json(res, 200, made);
      }

      if (path === JOIN) {
        const body = joinBody.safeParse(await readBody(req, 16 * 1024));
        if (!body.success) return json(res, 400, { error: "Paste the whole invite from the other side." });
        return json(res, 200, { server: await manager.join(body.data.invite, actor) });
      }

      if (path === A2A && addA2a) {
        const body = addBody.safeParse(await readBody(req, 64 * 1024));
        if (!body.success) return json(res, 400, { error: "Check the name, the address and the token of the A2A agent." });
        if (body.data.exposed?.some((bot) => !deps.knownBot(bot))) return json(res, 400, { error: NOT_A_BOT });
        return json(res, 200, addA2a(body.data, actor));
      }

      if (tokenOf !== undefined && rotateA2a) {
        req.resume();
        const made = rotateA2a(tokenOf, actor);
        if (made) return json(res, 200, made);
        const server = manager.renew?.(tokenOf, actor);
        return server ? json(res, 200, { server }) : json(res, 404, { error: NOT_HERE });
      }

      if (!id) return PASS;
      if (method === "DELETE") {
        req.resume();
        return (await manager.remove(id, actor)) ? json(res, 200, { ok: true }) : json(res, 404, { error: NOT_HERE });
      }
      const body = updateBody.safeParse(await readBody(req, 64 * 1024));
      if (!body.success) return json(res, 400, { error: "Check the name, the address, the token, the bots and the approval level." });
      if (body.data.exposed?.some((bot) => !deps.knownBot(bot))) return json(res, 400, { error: NOT_A_BOT });
      const updated = manager.update(id, body.data, actor);
      return updated ? json(res, 200, { server: updated }) : json(res, 404, { error: NOT_HERE });
    } catch (error) {
      if (error instanceof LinkedServerError) return json(res, error.status, { error: error.message });
      throw error;
    }
  };
}
