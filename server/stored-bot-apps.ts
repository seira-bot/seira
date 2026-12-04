import { grantScopedApps } from "../shared/connector-scopes.ts";
import { dropRetiredApps } from "./retired-apps.ts";
import type { BotRecord } from "./store.ts";

export function normalizeStoredBotApps(bot: Pick<BotRecord, "connectorTools" | "connectorScopes" | "composio">): boolean {
  const hadNull = bot.connectorTools === null;
  if (hadNull) delete bot.connectorTools;
  const dropped = dropRetiredApps(bot);
  const granted = grantScopedApps(bot);
  return hadNull || dropped || granted;
}
