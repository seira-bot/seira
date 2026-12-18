import { rankPinnedCircles } from "@/lib/pinned-circle-order";
import { partitionSidebarBots, type SidebarBot } from "@/lib/sidebar-layout";
import type { BotDockChoice } from "@/lib/sidebar-preferences";

type DockOptions = { viewerEmail: string | null | undefined; welcoming: string | null; order: readonly string[]; choice?: BotDockChoice };

/** Every bot the sidebar lists, the pinned ones first in their circle order: the bots the strip can show. */
export function botDockCandidates<T extends SidebarBot>(bots: T[], options: DockOptions): T[] {
  const { pinnedBots, unsectionedChief, unsectionedBots } = partitionSidebarBots(bots, {
    universalPins: true, viewerEmail: options.viewerEmail, welcoming: options.welcoming, flat: true,
  });
  return [...rankPinnedCircles(pinnedBots, options.order), ...(unsectionedChief ? [unsectionedChief] : []), ...unsectionedBots];
}

/** The pinned bots, less the ones this device took out of the strip, then the ones it added, in the order it added them. */
export function botDockBots<T extends SidebarBot>(bots: T[], options: DockOptions): T[] {
  const { pinnedBots } = partitionSidebarBots(bots, { universalPins: true, viewerEmail: options.viewerEmail, welcoming: options.welcoming });
  const removed = new Set(options.choice?.removed ?? []);
  const pinned = rankPinnedCircles(pinnedBots, options.order).filter((bot) => !removed.has(bot.id));
  const added = options.choice?.added ?? [];
  if (added.length === 0) return pinned;
  const shown = new Set(pinned.map((bot) => bot.id));
  const byId = new Map(botDockCandidates(bots, options).map((bot) => [bot.id, bot]));
  const extra = added.flatMap((id) => {
    const bot = byId.get(id);
    return bot && !shown.has(id) && !removed.has(id) ? [bot] : [];
  });
  return [...pinned, ...extra];
}

/** The choice after the person puts a bot in the strip or takes it out. The last choice for a bot wins, whether or not
 * it is pinned later. */
export function toggleBotDockChoice(choice: BotDockChoice, id: string, show: boolean): BotDockChoice {
  const added = choice.added.filter((entry) => entry !== id);
  const removed = choice.removed.filter((entry) => entry !== id);
  return show ? { added: [...added, id], removed } : { added, removed: [...removed, id] };
}

/** The strip is 3.5rem wide. Classes stay whole strings so Tailwind finds them; the bell steps in by the same width. */
export const BOT_DOCK_WIDTH_CLASS = "w-14";
export const BOT_DOCK_BELL_INSET_CLASS = "end-14";
