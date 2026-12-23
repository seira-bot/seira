// Usage caps follow the bots: deleting a bot removes its cap, and a start removes the cap of a bot that does not exist.
import { isLinkedId } from "../bot-link/protocol.ts";
import type { Store } from "../store.ts";
import type { UsageCapsConfig } from "../usage-caps-config.ts";

export interface GoneBotCaps {
  /** For a bot the store does not have, whose row a page may send back. "gone": deleted since the start, or a leftover
   * whose cap is still saved. "away": a linked place's bot with a saved cap, whose place is not here now. */
  knew(botId: string): "gone" | "away" | undefined;
}

export function createGoneBotCaps(deps: {
  store: Pick<Store, "bots" | "botsLoaded" | "onChange">;
  caps(): UsageCapsConfig | undefined;
  save(caps: UsageCapsConfig): void;
}): GoneBotCaps {
  const deleted = new Set<string>();
  const keepOnly = (keep: (botId: string) => boolean) => {
    const caps = deps.caps();
    const saved = Object.entries(caps?.bots ?? {});
    const kept = saved.filter(([botId]) => keep(botId));
    if (kept.length === saved.length) return;
    try {
      deps.save({ ...caps, bots: Object.fromEntries(kept) });
    } catch (error) {
      console.warn("usage caps: could not remove a deleted bot's cap; the next start tries again", error);
    }
  };
  if (deps.store.botsLoaded) {
    const here = new Set(deps.store.bots.map((bot) => bot.id));
    // Bots of a linked place are not known yet at start.
    keepOnly((botId) => here.has(botId) || isLinkedId(botId));
  }
  deps.store.onChange((change) => {
    if (change.type !== "bot.deleted") return;
    deleted.add(change.botId);
    keepOnly((botId) => botId !== change.botId);
  });
  return {
    knew: (botId) => {
      if (deleted.has(botId)) return "gone";
      if (!Object.hasOwn(deps.caps()?.bots ?? {}, botId)) return undefined;
      return isLinkedId(botId) ? "away" : "gone";
    },
  };
}
