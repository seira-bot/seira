import { activeLocale, documentLanguage, t } from "@/lib/i18n";
import { modelColor } from "@/lib/model-color";
import { formatTokens, hasFiniteCost } from "@/lib/usage";
import { formatCost, formatDuration, rangeDays, usageChange, type UsageChange } from "@/lib/usage-trace";
import { useStore } from "@/state/store";
import type { TraceList } from "../../../shared/usage-trace";
import { SettingsEmptyRow, SettingsGroup, SettingsRows } from "../SettingsPrimitives";
import { SeiraCharacter } from "../seira-character";
import { modelName, StatStrip } from "./TraceWaterfall";
import { barTokens, ModelLegend, type UsageGroup, type UsageSummary } from "./usage-groups";

function changeNote(change: UsageChange | null): string | undefined {
  if (!change) return undefined;
  if (change.kind === "new") return t("usage.overview.changeNew");
  if (change.kind === "same") return t("usage.overview.changeSame");
  return t(change.kind === "more" ? "usage.overview.changeMore" : "usage.overview.changeLess", { percent: String(change.percent) });
}

const runCount = (list: TraceList) => list.count ?? list.roots.length;

/** The period's totals, each with how it moved from the same number of days before. */
export function OverviewTotals({ list, previous }: { list: TraceList; previous: TraceList | null }) {
  const now = list.totals;
  const before = previous?.totals;
  const note = (current: number, earlier: number | undefined) => before ? changeNote(usageChange(current, earlier ?? 0)) : undefined;
  const cached = now.input > 0 ? Math.round((now.cachedInput / now.input) * 100) : null;
  const runs = runCount(list);
  return (
    <StatStrip items={[
      { label: t("trace.stat.cost"), value: formatCost(now.costUsd), note: now.costUsd === null ? undefined : note(now.costUsd, before?.costUsd ?? 0) },
      { label: t("trace.stat.tokens"), value: formatTokens(now.tokens), note: note(now.tokens, before?.tokens),
        hint: t("trace.tokensHover", { input: formatTokens(now.input), cached: formatTokens(now.cachedInput), output: formatTokens(now.output) }) },
      { label: t("usage.page.runs"), value: `${runs}${list.count === undefined && list.next !== undefined ? "+" : ""}`,
        note: previous && list.count !== undefined && previous.count !== undefined ? changeNote(usageChange(runs, previous.count)) : undefined },
      { label: t("trace.stat.time"), value: now.durationMs > 0 ? formatDuration(Math.max(1_000, now.durationMs)) : "—", note: note(now.durationMs, before?.durationMs) },
      { label: t("usage.overview.cached"), value: cached === null ? "—" : `${cached}%`, hint: t("usage.overview.cachedHint") },
      { label: t("trace.stat.errors"), value: String(now.errors), ...(now.errors ? { tone: "danger" as const } : {}) },
    ]} />
  );
}

function dayLabel(day: string, options: Intl.DateTimeFormatOptions): string {
  return new Date(`${day}T00:00:00Z`).toLocaleDateString(documentLanguage(activeLocale()), { ...options, timeZone: "UTC" });
}

function DayBar({ day, group, max }: { day: string; group: UsageGroup | undefined; max: number }) {
  const { state } = useStore();
  const tokens = group ? barTokens(group) : 0;
  const pieces = (group?.segments?.length ? group.segments : group ? [group] : []).filter((piece) => barTokens(piece) > 0);
  const cost = group && hasFiniteCost(group.costUsd) && group.costUsd > 0 ? ` · ${formatCost(group.costUsd)}` : "";
  const summary = `${dayLabel(day, { weekday: "short", month: "short", day: "numeric" })} · ${t("usage.overview.dayTokens", { tokens: formatTokens(tokens) })}${cost}`;
  const lines = [summary, ...pieces.map((piece) => `${modelName(piece.label, state.instances)} · ${formatTokens(barTokens(piece))}`)];
  return (
    <li className="flex h-full min-w-0 flex-1 flex-col justify-end" title={lines.join("\n")} data-usage-day={day}>
      <span className="sr-only">{summary}</span>
      {tokens > 0 ? (
        <span aria-hidden="true" className="flex flex-col-reverse gap-0.5 overflow-hidden rounded-t-sm" style={{ height: `${Math.max(3, (tokens / max) * 100)}%` }}>
          {pieces.map((piece) => (
            <span key={piece.key} className="min-h-px w-full" data-model-color={modelColor(piece.key)}
              style={{ flexGrow: barTokens(piece), backgroundColor: modelColor(piece.key) }} />
          ))}
        </span>
      ) : <span aria-hidden="true" className="h-px w-full bg-ink/[0.12]" />}
    </li>
  );
}

/** Tokens per day across the period, each day's bar stacked by model in the model's own colour. */
export function DailyUsage({ range, summary }: { range: { from: string; to: string }; summary: UsageSummary | null }) {
  const days = rangeDays(range);
  if (days.length < 2) return null;
  const byDay = new Map((summary?.groupBy === "day" ? summary.groups : []).map((group) => [group.key.replace(/^day:/, ""), group]));
  const max = Math.max(0, ...[...byDay.values()].map(barTokens));
  const edge = (day: string) => dayLabel(day, { month: "short", day: "numeric" });
  return (
    <SettingsGroup label={t("usage.overview.daily")} block="daily">
      <SettingsRows>
        {!summary ? <SettingsEmptyRow>{t("common.checking")}</SettingsEmptyRow>
          : max <= 0 ? <SettingsEmptyRow><SeiraCharacter state="sleep" size={48} className="me-3" />{t("usage.page.whereEmpty")}</SettingsEmptyRow>
          : (
            <div className="px-4 pb-3 pt-3" data-testid="usage-daily">
              <div className="mb-1.5 text-[11px] leading-4 tabular-nums text-ink-tertiary">{t("usage.overview.dayTokens", { tokens: formatTokens(max) })}</div>
              <ol aria-label={t("usage.overview.daily")} className="flex h-28 items-end gap-0.5 border-b border-hairline">
                {days.map((day) => <DayBar key={day} day={day} group={byDay.get(day)} max={max} />)}
              </ol>
              <div aria-hidden="true" className="mt-1.5 flex justify-between text-[11px] leading-4 tabular-nums text-ink-tertiary">
                <span>{edge(days[0]!)}</span><span>{edge(days.at(-1)!)}</span>
              </div>
              <ModelLegend groups={summary.groups} />
            </div>
          )}
      </SettingsRows>
    </SettingsGroup>
  );
}
