import { useEffect, useState } from "react";
import { modelColor } from "@/lib/model-color";
import { headlineTokens } from "@/lib/usage";
import { api, useStore } from "@/state/store";
import type { BudgetState } from "../UsageBudget";
import type { UsageCapView } from "../UsageCaps";
import { modelName } from "./TraceWaterfall";

export type UsageGroupBy = "bot" | "model" | "user" | "day" | "engine" | "routine" | "department" | "source" | "thread";

export interface UsageGroup {
  key: string;
  label: string;
  turns: number;
  input: number;
  output: number;
  cachedInput: number;
  costUsd: number | null;
  /** The additive tokens the bar shows, summed row by row on the server. */
  barTokens?: number;
  /** The group broken down by the requested split, largest first. */
  segments?: UsageGroup[];
  /** By chat: its title and the bot or room it opens on, when this viewer may open it. */
  chat?: { ownerId: string; ownerName: string; title: string };
}

export interface UsageSummary {
  groupBy: UsageGroupBy;
  groups: UsageGroup[];
  /** The period as a whole; `unpriced` counts its turns whose model has no price, booked at $0. */
  total?: { turns: number; unpriced: number };
  budget?: BudgetState | null;
  caps?: UsageCapView | null;
  /** Dollars booked on engines signed in with a subscription: an estimate nobody is billed. */
  notBilled?: { usd: number; turns: number };
}

/** The tokens a bar shows: the server's additive sum when present, or the older aggregate. */
export function barTokens(group: UsageGroup): number {
  return group.barTokens ?? headlineTokens(group);
}

/** Loads the usage summary for a range and grouping, optionally split by model, and refreshes with `version`. */
export function useUsageGroups(
  range: { from: string; to: string },
  groupBy: UsageGroupBy,
  version: number,
  splitBy?: "model",
): UsageSummary | null {
  const [summary, setSummary] = useState<UsageSummary | null>(null);
  useEffect(() => {
    let current = true;
    void api(`/api/usage?from=${encodeURIComponent(range.from)}&to=${encodeURIComponent(range.to)}&groupBy=${groupBy}${splitBy ? `&splitBy=${splitBy}` : ""}`)
      .then((next: UsageSummary) => { if (current) setSummary(next); })
      .catch(() => { if (current) setSummary(null); });
    return () => { current = false; };
  }, [range.from, range.to, groupBy, splitBy, version]);
  return summary;
}

/** The colours a stacked bar is made of, so its slices read without hovering. */
export function ModelLegend({ groups }: { groups: readonly UsageGroup[] }) {
  const { state } = useStore();
  const totals = new Map<string, { label: string; tokens: number }>();
  for (const group of groups) {
    for (const piece of group.segments ?? []) {
      const seen = totals.get(piece.key);
      totals.set(piece.key, { label: piece.label, tokens: (seen?.tokens ?? 0) + headlineTokens(piece) });
    }
  }
  const items = [...totals.entries()].sort((a, b) => b[1].tokens - a[1].tokens);
  if (items.length < 2) return null;
  return (
    <ul className="mt-3 flex flex-wrap gap-x-3 gap-y-1">
      {items.map(([key, item]) => (
        <li key={key} className="flex min-w-0 items-center gap-1.5 text-[11px] text-ink-secondary">
          <span aria-hidden="true" data-model-color={modelColor(key)} className="size-2 shrink-0 rounded-full" style={{ backgroundColor: modelColor(key) }} />
          <span className="max-w-[9rem] truncate">{modelName(item.label, state.instances)}</span>
        </li>
      ))}
    </ul>
  );
}
