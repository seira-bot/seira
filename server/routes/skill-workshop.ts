import { z } from "zod";

import { isSkillName } from "../../shared/skill-md.ts";
import type { WorkshopAction, WorkshopEvaluation, WorkshopView } from "../../shared/skill-workshop.ts";
import { ownerOrAdmin } from "../request-auth.ts";
import type { BotRecord, Store } from "../store.ts";
import { PASS, type RouteHandler } from "./table.ts";

type Reply = WorkshopView | WorkshopEvaluation | { error: string };

interface WorkshopRoutes {
  store: Pick<Store, "bot">;
  workshop: {
    view(bot: BotRecord): WorkshopView;
    act(bot: BotRecord, action: WorkshopAction): Reply;
  };
  busy(): boolean;
}

const id = z.uuid();
const name = z.string().refine(isSkillName);
const version = { name, sha256: z.string().regex(/^[0-9a-f]{64}$/) };
const output = z.string().max(8192);
const sample = z.strictObject({
  input: z.string().trim().min(1).max(2048),
  shouldTrigger: z.boolean(),
  required: z.array(z.string().trim().min(1).max(256)).max(32),
  baseline: output,
  candidate: output,
}).refine((item) => item.shouldTrigger === (item.required.length > 0));
const action = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("removeProject"), id }),
  z.strictObject({ action: z.enum(["approve", "reject"]), id }),
  z.strictObject({ action: z.enum(["pin", "lock"]), ...version, value: z.boolean() }),
  z.strictObject({ action: z.literal("restore"), ...version, versionId: id, revision: version.sha256.optional() }),
  z.strictObject({ action: z.literal("archive"), ...version, revision: version.sha256.optional() }),
  z.strictObject({ action: z.enum(["compact", "share"]), ...version }),
  z.strictObject({ action: z.literal("merge"), ...version, other: name }),
  z.strictObject({ action: z.literal("outcome"), ...version, passed: z.boolean() }),
  z.strictObject({ action: z.literal("evaluate"), id, cases: z.array(sample).min(2).max(16) }),
]);

export function createSkillWorkshopRoutes({ store, workshop, busy }: WorkshopRoutes): RouteHandler {
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const match = /^\/api\/bots\/([\w-]+)\/skill-workshop$/.exec(path);
    if (!match || (method !== "GET" && method !== "POST")) return PASS;
    if (!auth.scopes.includes("admin") || !ownerOrAdmin(auth)) return json(res, 403, { error: "Only an admin can manage learned skills." });
    res.setHeader("Cache-Control", "no-store");
    let input: WorkshopAction | undefined;
    if (method === "POST") {
      if (req.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
        return json(res, 415, { error: "Send JSON." });
      }
      const parsed = action.safeParse(await readBody(req, 256 * 1024));
      if (!parsed.success) return json(res, 400, { error: "Check the skill action and its fields." });
      input = parsed.data;
    }
    const bot = store.bot(match[1]!);
    if (!bot || bot.home) return json(res, 404, { error: "No such bot here." });
    if (busy()) return json(res, 409, { error: "Wait for workspace maintenance to finish." });
    const result = input ? workshop.act(bot, input) : workshop.view(bot);
    return json(res, "error" in result ? 409 : 200, result);
  };
}
