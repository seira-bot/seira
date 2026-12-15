import { useState } from "react";
import { KeyRound, Plus, Search } from "lucide-react";
import { t } from "@/lib/i18n";
import { resetTime, useEngineLimits, type EngineLimit } from "@/lib/limit-resets";
import type { InstanceInfo } from "@/state/store";
import { SettingsProviderMark } from "../SettingsProviderMark";
import { SettingsLinkRow, SettingsRows } from "../../SettingsPrimitives";
import { SettingsDialog } from "../SettingsDialog";

export function AddProvider({ providers, titleOf, onPick, onAddGlm }: {
  providers: InstanceInfo[];
  titleOf: (instance: InstanceInfo) => string;
  onPick: (instance: InstanceInfo) => void;
  onAddGlm?: () => void;
}) {
  const [query, setQuery] = useState<string | null>(null);
  const title = t("settings.ai.addProvider");
  const filter = query?.trim().toLowerCase() ?? "";
  const matches = providers.filter((instance) => titleOf(instance).toLowerCase().includes(filter));
  const glm = onAddGlm && (t("settings.glm.title").toLowerCase().includes(filter) || "zai-coding-plan".includes(filter));
  const close = () => setQuery(null);
  return <>
    <button type="button" className="ui-button ui-button-md ui-button-primary rounded-full" aria-label={title} title={title}
      data-add-provider="" aria-haspopup="dialog" onClick={() => setQuery("")}>
      <Plus size={14} aria-hidden="true" />
      <span className="hidden @min-[460px]/providers:inline">{title}</span>
    </button>
    {query !== null && (
      <SettingsDialog title={title} onClose={close}>
        <label className="flex items-center gap-2 rounded-lg border border-(--settings-edge) bg-control px-3 focus-within:outline-2 focus-within:outline-focus">
          <Search size={14} aria-hidden="true" className="text-ink-secondary" />
          <input type="search" value={query} onChange={(event) => setQuery(event.target.value)}
            className="h-9 w-full min-w-0 bg-transparent text-[14px] text-ink outline-none"
            placeholder={t("settings.search")} aria-label={t("settings.search")} />
        </label>
        <div className="min-h-0 overflow-y-auto">
          {!glm && matches.length === 0 && <p role="status" className="py-3 text-[13px] text-ink-secondary">{t("chat.find.noResults")}</p>}
          <SettingsRows icons>
            {glm && <SettingsLinkRow title={t("settings.glm.title")} subtitle={t("settings.glm.via")}
              leading={<KeyRound size={18} aria-hidden="true" />} onClick={() => { close(); onAddGlm(); }} />}
            {matches.map((instance) => (
              <SettingsLinkRow key={instance.instanceId} title={titleOf(instance)} leading={<SettingsProviderMark instance={instance} size={20} />}
                onClick={() => { close(); onPick(instance); }} />
            ))}
          </SettingsRows>
        </div>
      </SettingsDialog>
    )}
  </>;
}

export function weeklyUsage(instance: InstanceInfo, limits: EngineLimit[], now: number) {
  const limit = limits.find((entry) => entry.engine === instance.instanceId);
  if (!limit) return null;
  const account = instance.snapshot.account?.email;
  if (account && limit.email && limit.email.toLowerCase() !== account.toLowerCase()) return null;
  const weekly = limit.windows?.find((entry) => entry.window === "weekly") ?? (limit.window === "weekly" ? limit : null);
  if (!weekly || weekly.usedPercent == null || !Number.isFinite(weekly.usedPercent)) return null;
  if (weekly.resetsAt != null && weekly.resetsAt <= now) return null;
  return { used: Math.min(100, Math.max(0, Math.round(weekly.usedPercent))), resetsAt: weekly.resetsAt };
}

export function ProviderUsage({ instance }: { instance: InstanceInfo }) {
  const limits = useEngineLimits();
  const weekly = weeklyUsage(instance, limits, Date.now());
  if (!weekly) return null;
  const { used, resetsAt } = weekly;
  const reset = resetsAt ? t("limits.resets", { time: resetTime(resetsAt) }) : "";
  const label = [t("planUsage.weekly"), t("planUsage.used", { used }), reset].filter(Boolean).join(" · ");
  return (
    <span title={label} data-provider-weekly={instance.instanceId} className="hidden shrink-0 items-center gap-3 text-[12px] leading-4 tabular-nums text-ink-secondary @min-[420px]/rows:flex">
      <span aria-hidden="true" className="hidden h-1 w-16 overflow-hidden rounded-full bg-ink/10 @min-[560px]/rows:block">
        <span className="block h-full rounded-full bg-accent" style={{ width: `${used}%` }} />
      </span>
      <span className="sr-only">{label}</span>
      <span aria-hidden="true" className="flex flex-col items-end">
        <span>{t("planUsage.weekly")}</span>
        <span>{t("planUsage.used", { used })}</span>
      </span>
    </span>
  );
}
