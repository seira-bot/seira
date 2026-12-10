import { cn } from "@/lib/cn";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { panelStatusCounts, type PanelStatusCounts } from "@/lib/panel-threads";
import { useStoreSelector } from "@/state/store-select";
import type { Bot, Group } from "@/state/store";

const BADGES: ReadonlyArray<{ status: keyof PanelStatusCounts; label: LocaleKey; tone: string }> = [
  { status: "waiting", label: "panel.badge.waiting", tone: "bg-warning text-panel" },
  { status: "running", label: "panel.badge.running", tone: "bg-success text-panel" },
  { status: "failed", label: "panel.badge.failed", tone: "bg-danger text-panel" },
];

/** Status badges of a bot or room row in Panel mode: how many of its threads run, wait on you or failed. */
export function PanelRowStatus({ owner }: { owner: Bot | Group }) {
  const bots = useStoreSelector((state) => state.bots);
  const counts = panelStatusCounts(owner, bots);
  const shown = BADGES.filter((badge) => counts[badge.status] > 0);
  if (shown.length === 0) return null;
  return (
    <span data-panel-row-status={owner.id} className="ml-auto flex shrink-0 items-center gap-1">
      {shown.map((badge) => {
        const label = t(badge.label, { count: counts[badge.status] });
        return (
          <span key={badge.status} role="img" aria-label={label} title={label} data-panel-badge={badge.status}
            className={cn("flex h-4 min-w-4 items-center justify-center rounded-full px-1 text-[10px] font-semibold leading-none tabular-nums", badge.tone)}>
            <span aria-hidden="true">{counts[badge.status]}</span>
          </span>
        );
      })}
    </span>
  );
}
