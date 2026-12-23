import type { IncomingMessage } from "node:http";
import { z } from "zod";

import { ESTATE_TARGETS } from "../../shared/estate-target.ts";
import type { AdminActionRow } from "../admin-activity.ts";
import type { EstateTargetChoice } from "../pages/estate-target.ts";
import type { RequestAuth } from "../request-auth.ts";
import { signedInAdmin } from "./estate-connection.ts";
import { PASS, type RouteHandler } from "./table.ts";

export const ESTATE_TARGET_PATH = "/api/estates/target";
const bodySchema = z.strictObject({ target: z.enum(ESTATE_TARGETS) });

export function createEstateTargetRoutes(deps: {
  /** Null where the server is not a self-hosted one. */
  target: EstateTargetChoice | null;
  audit(auth: RequestAuth, req: IncomingMessage, row: Omit<AdminActionRow, "at" | "actor">): void;
}): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const { target } = deps;
    if (path !== ESTATE_TARGET_PATH || !target || !["GET", "PUT"].includes(method)) return PASS;
    res.setHeader("cache-control", "no-store");
    if (!signedInAdmin(auth)) return json(res, 403, { error: "Only an admin who is signed in to this server can choose where new Estates go." });
    if (method === "GET") return json(res, 200, target.status());
    const body = bodySchema.safeParse(await readBody(req, 1024));
    if (!body.success) return json(res, 400, { error: "target must be server or link." });
    const before = target.chosen();
    if (!target.choose(body.data.target)) return json(res, 409, { error: "New Estates can't go there right now." });
    if (before !== body.data.target) deps.audit(auth, req, { category: "config", action: "estates.target", target: { kind: "settings" } });
    return json(res, 200, target.status());
  };
}
