import type { RequestAuth } from "../request-auth.ts";
import { grantsSchema, type GroupGrants } from "../subagent-groups/grants.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface SubagentGroupRoutesDeps {
  /** The key of the person whose own action this request is, else null. */
  person(auth: RequestAuth): string | null;
  grants: Pick<GroupGrants, "get" | "set">;
  provider(instanceId: string): boolean;
}

/** GET and PUT /api/subagent-groups/models: which AI providers and models the person who asks allows for their own groups of
 * helper tasks. Security invariant: a script's token, a local service and a session that ended choose nothing. */
export function createSubagentGroupRoutes({ person, grants, provider }: SubagentGroupRoutesDeps): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    if (path !== "/api/subagent-groups/models") return PASS;
    const key = person(auth);
    if (key === null) return json(res, 403, { error: "Only a person can choose this, in Seira." });
    if (method === "PUT") {
      const body = await readBody(req, 128 * 1024);
      // The body can take a while, and the person can leave meanwhile.
      if (person(auth) !== key) return json(res, 403, { error: "You are signed out. Sign in again." });
      const parsed = grantsSchema.safeParse(body && typeof body === "object" ? (body as { models?: unknown }).models : undefined);
      if (!parsed.success) return json(res, 400, { error: "send { models: [{ instanceId, model }] }: a provider without a model allows all of its models" });
      const had = new Set(grants.get(key).map(({ instanceId }) => instanceId));
      if (parsed.data.some(({ instanceId }) => !had.has(instanceId) && !provider(instanceId))) return json(res, 400, { error: "That AI provider isn't set up here." });
      grants.set(key, parsed.data);
    } else if (method !== "GET") return json(res, 405, { error: "method not allowed" });
    return json(res, 200, { models: grants.get(key) });
  };
}
