import type { IncomingMessage } from "node:http";

import { NO_SUCH_BOT } from "../../shared/bot-read.ts";
import { botCopy, capsWithCopy } from "../bot-copy.ts";
import { botLimitRefusal } from "../bot-limit.ts";
import { freshLook } from "../bot-look.ts";
import { newId } from "../contracts.ts";
import { atLeast } from "../../shared/bot-access.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { UsageCapsConfig } from "../usage-caps-config.ts";
import { refusalBody } from "../user-errors.ts";
import { botAnswers, RETRY_KEY, type BotCreateRouteDeps } from "./bots-create.ts";
import { companionAccessCurrent, fromPairedDevice, isPairedAdmin } from "./paired-device.ts";
import { PASS, type RouteHandler } from "./table.ts";

export type BotDuplicateRouteDeps = Pick<BotCreateRouteDeps,
  "store" | "cfg" | "maxWorkspaceBots" | "paused" | "hostedModels" | "checkedModelSelection" | "wireBot" | "visibleTo" | "team"
> & {
  /** Whether a person paused the bot, its department or every bot. */
  held(botId: string): boolean;
  sessionLive(sessionId: string): boolean;
  saveUsageCaps(caps: UsageCapsConfig): void;
};

const DUPLICATE = /^\/api\/bots\/([\w-]+)\/duplicate$/;

/** Whether a phone's own stream offers Duplicate. The route still decides each request. */
export const mayDuplicateBots = (req: IncomingMessage, auth: RequestAuth): boolean =>
  isPairedAdmin(auth) || (auth.kind === "loopback" && fromPairedDevice(req, auth));

const teamEmail = (auth: RequestAuth): string | undefined =>
  auth.kind === "session" && auth.session.membershipAuthority === "team" ? auth.session.email?.trim().toLowerCase() || undefined : undefined;

export function createBotDuplicateRoute(deps: BotDuplicateRouteDeps): RouteHandler {
  const { store, cfg } = deps;
  const answers = botAnswers(deps);
  return async ({ req, res, path, method, auth, json, readBody }) => {
    const sourceId = method === "POST" ? DUPLICATE.exec(path)?.[1] : undefined;
    if (!sourceId) return PASS;
    const admin = auth.kind !== "session" || auth.scopes.includes("admin");
    const email = teamEmail(auth);
    if (!admin && (!deps.team || !email)) return json(res, 403, { error: "forbidden: this session lacks the admin scope" });
    const body: unknown = await readBody(req);
    if ((auth.kind === "session" && !deps.sessionLive(auth.session.id)) || !companionAccessCurrent(req, auth)) {
      return json(res, 401, { error: "unauthorized: this session has expired or was revoked" });
    }
    const retryKey = body && typeof body === "object" && !Array.isArray(body) && Object.keys(body).length === 1
      ? (body as { retryKey?: unknown }).retryKey : undefined;
    if (typeof retryKey !== "string" || !RETRY_KEY.test(retryKey)) {
      return json(res, 400, { error: "Send only retryKey: 16 to 128 letters, digits, - and _" });
    }
    // Everything from here to the save is synchronous, so two requests with one key cannot both make a copy.
    const visible = deps.visibleTo(auth);
    const source = store.bots.find((bot) => bot.id === sourceId);
    if (!source || !visible.bot(source.id)) return json(res, 404, { error: NO_SUCH_BOT });
    // Security invariant: a person's own Seira is hidden from every admin only by its mark, which a copy does not carry.
    if (source.defaultBot?.person) return json(res, 403, { error: "forbidden: a person's own Seira cannot be duplicated" });
    if (!admin && (source.defaultBot || !atLeast(visible.level(source.id), "edit"))) {
      return json(res, 403, { error: "forbidden: only someone who can edit this bot can duplicate it" });
    }
    const scope = ["duplicate", email ?? "", source.id, retryKey].join("\u0000");
    const made = store.bots.find((bot) => bot.createRetry?.scope === scope);
    if (made) {
      const again = answers.replay(made, auth);
      return json(res, again.status, again.body);
    }
    if (source.movedTo) return json(res, 409, { error: "This bot is moving or has moved to another workspace." });
    if (deps.held(source.id)) return json(res, 409, { error: "This bot is paused. Resume it first." });
    if (!visible.keepsNewBotIn(source.section)) return json(res, 403, { error: "forbidden: you cannot add a bot to this bot's department" });
    const checked = deps.checkedModelSelection(source.modelSelection);
    if (!checked.ok) return json(res, checked.status, refusalBody(checked));
    if (deps.hostedModels && !deps.hostedModels.allows(checked.selection)) return json(res, 400, { error: deps.hostedModels.error() });
    if (store.bots.length >= deps.maxWorkspaceBots) return json(res, 409, { error: botLimitRefusal(deps.maxWorkspaceBots) });

    const { profile, fields } = botCopy(source, store.bots.filter((bot) => visible.bot(bot.id)), { admin, email, team: Boolean(deps.team) });
    const id = newId();
    const before = cfg.usageCaps;
    const caps = capsWithCopy(before, source.id, id);
    // The cap is saved first: a stop between the two saves leaves a cap for no bot, never a copy without its cap.
    if (caps) deps.saveUsageCaps(caps);
    try {
      const copy = store.createBot({ ...profile, ...freshLook(store.bots) }, { id, copied: fields, createRetry: { scope, at: Date.now() } });
      return json(res, 201, answers.created(copy));
    } catch (error) {
      if (caps && before && !store.bots.some((bot) => bot.id === id)) deps.saveUsageCaps(before);
      throw error;
    }
  };
}
