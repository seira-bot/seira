import { useEffect, useState } from "react";
import { cn } from "@/lib/cn";
import { activeLocale, documentLanguage, t } from "@/lib/i18n";
import { fetchPlanHistory } from "@/lib/usage-trace";
import type { PlanHistory, PlanHistoryWindow } from "../../../shared/plan-usage-history";
import { providerLabel } from "../PlanUsage";
import { SettingsGroup, SettingsRows } from "../SettingsPrimitives";

export interface PlanHistoryRow {
  provider: string;
  name: string;
  weeks: PlanHistoryWindow[];
  /** Five-hour windows seen, and how many of them reached the limit. */
  fiveHour: { total: number; full: number };
}

const FULL = 100;

/** One row per plan with a weekly window, in the order the plans first appear. */
export function planHistoryRows(history: PlanHistory): PlanHistoryRow[] {
  const rows = new Map<string, PlanHistoryRow>();
  for (const window of history.windows) {
    const row = rows.get(window.provider) ?? { provider: window.provider, name: window.name, weeks: [], fiveHour: { total: 0, full: 0 } };
    row.name = window.name;
    if (window.kind === "weekly") row.weeks.push(window);
    else {
      row.fiveHour.total += 1;
      if (window.peakPercent >= FULL) row.fiveHour.full += 1;
    }
    rows.set(window.provider, row);
  }
  return [...rows.values()].filter((row) => row.weeks.length > 0);
}

const dateLabel = (at: string) => new Date(at).toLocaleDateString(documentLanguage(activeLocale()), { month: "short", day: "numeric" });

function WeekBar({ week, now }: { week: PlanHistoryWindow; now: number }) {
  const current = Date.parse(week.resetsAt) > now;
  const used = Math.round(week.peakPercent);
  const label = t(current ? "planUsage.history.weekNow" : "planUsage.history.week", { used, date: dateLabel(week.resetsAt) });
  return (
    <li className="flex h-full min-w-0 max-w-10 flex-1 flex-col justify-end" title={label} data-plan-week={week.resetsAt} data-current={current ? "" : undefined}>
      <span className="sr-only">{label}</span>
      <span aria-hidden="true" className={cn("w-full rounded-t-sm", current ? "bg-ink" : "bg-ink/[0.42]")} style={{ height: `${Math.max(2, Math.min(FULL, used))}%` }} />
    </li>
  );
}

function PlanWeeks({ row, now }: { row: PlanHistoryRow; now: number }) {
  const name = providerLabel(row);
  const full = row.weeks.filter((week) => week.peakPercent >= FULL).length;
  const highest = Math.round(Math.max(...row.weeks.map((week) => week.peakPercent)));
  return (
    <div className="px-4 py-3" data-testid="plan-history" data-provider={row.provider}>
      <div className="mb-2 flex min-w-0 items-baseline justify-between gap-3 text-[13px] leading-[18px]">
        <span className="truncate text-ink">{name}</span>
        <span className="shrink-0 tabular-nums text-ink-secondary">
          {full > 0 ? t("planUsage.history.ranOut", { count: full, weeks: row.weeks.length }) : t("planUsage.history.highest", { used: highest })}
        </span>
      </div>
      <div aria-hidden="true" className="mb-1 text-end text-[11px] leading-4 tabular-nums text-ink-tertiary">{t("planUsage.history.limit")}</div>
      <div className="relative">
        <span aria-hidden="true" className="absolute inset-x-0 top-0 border-t border-dashed border-hairline" />
        <ol aria-label={t("planUsage.history.chart", { name })} className="flex h-20 items-end justify-end gap-1 border-b border-hairline">
          {row.weeks.map((week) => <WeekBar key={week.resetsAt} week={week} now={now} />)}
        </ol>
      </div>
      <div aria-hidden="true" className="mt-1.5 flex justify-between text-[11px] leading-4 tabular-nums text-ink-tertiary">
        <span>{dateLabel(row.weeks[0]!.resetsAt)}</span><span>{dateLabel(row.weeks.at(-1)!.resetsAt)}</span>
      </div>
      {row.fiveHour.full > 0 && (
        <p className="mt-2 text-[12px] leading-4 text-ink-secondary">{t("planUsage.history.fiveHour", { count: row.fiveHour.full, total: row.fiveHour.total })}</p>
      )}
    </div>
  );
}

/** The most each plan's weekly limit was used, one bar per week the server kept, the week open now darker. */
export function PlanHistoryCard() {
  const [history, setHistory] = useState<PlanHistory | null>(null);
  useEffect(() => {
    let current = true;
    void fetchPlanHistory().then((next) => { if (current) setHistory(next); }).catch(() => {});
    return () => { current = false; };
  }, []);
  const rows = history ? planHistoryRows(history) : [];
  if (!rows.length) return null;
  const now = Date.now();
  return (
    <SettingsGroup label={t("planUsage.history.title")} block="plan-history" footnote={t("planUsage.history.footnote")}>
      <SettingsRows>
        {rows.map((row) => <PlanWeeks key={row.provider} row={row} now={now} />)}
      </SettingsRows>
    </SettingsGroup>
  );
}
