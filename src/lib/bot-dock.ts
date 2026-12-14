import { rankPinnedCircles } from "@/lib/pinned-circle-order";
import { partitionSidebarBots, type SidebarBot } from "@/lib/sidebar-layout";

export function botDockBots<T extends SidebarBot>(
  bots: T[],
  options: { viewerEmail: string | null | undefined; welcoming: string | null; order: readonly string[] },
): T[] {
  const { pinnedBots } = partitionSidebarBots(bots, { universalPins: true, viewerEmail: options.viewerEmail, welcoming: options.welcoming });
  return rankPinnedCircles(pinnedBots, options.order);
}

/** The strip is 3.5rem wide. Classes stay whole strings so Tailwind finds them; the bell steps in by the same width. */
export const BOT_DOCK_WIDTH_CLASS = "w-14";
export const BOT_DOCK_BELL_INSET_CLASS = "end-14";
