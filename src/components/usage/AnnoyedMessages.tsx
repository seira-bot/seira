import { useEffect, useState } from "react";
import { activeLocale, documentLanguage, t } from "@/lib/i18n";
import { currentBotName, fetchAnnoyance } from "@/lib/usage-trace";
import { useStore } from "@/state/store";
import { ANNOYANCE_MIN_MESSAGES, type AnnoyanceGroup, type AnnoyanceView } from "../../../shared/usage-annoyance";
import { BotAvatar } from "../Avatar";
import { Select } from "../Select";
import { SettingRow, SettingsEmptyRow, SettingsGroup, SettingsRows } from "../SettingsPrimitives";
import { AnnoyanceCheckRow } from "./AnnoyanceCheckRow";
import { modelName } from "./TraceWaterfall";

const SHOWN = 8;

const rate = (group: AnnoyanceGroup) =>
  (group.annoyed / group.messages).toLocaleString(documentLanguage(activeLocale()), { style: "percent", maximumFractionDigits: 0 });

/** How often the owner's messages sound annoyed, per bot or model; only the owner's own page has it. */
export function AnnoyedMessages({ range, version }: { range: { from: string; to: string }; version: number }) {
  const { state } = useStore();
  const [by, setBy] = useState<"bots" | "models">("bots");
  const [view, setView] = useState<AnnoyanceView | null>(null);
  const [checked, setChecked] = useState(0);
  useEffect(() => {
    let current = true;
    void fetchAnnoyance(range).then((next) => { if (current) setView(next); }).catch(() => { if (current) setView(null); });
    return () => { current = false; };
  }, [range, version, checked]);
  if (!view?.bots) return null;
  const botOf = (group: AnnoyanceGroup) => state.bots.find((bot) => `bot:${bot.id}` === group.key);
  const title = (group: AnnoyanceGroup) => {
    if (by === "bots") return group.key === "bot:private" ? t("usage.history.privateBot") : currentBotName(state.bots, group.key.slice("bot:".length), group.label);
    const named = group.model ? modelName(group.model, state.instances) : group.label;
    return named === group.model ? group.label : named;
  };
  return (
    <SettingsGroup label={t("usage.annoyed.title")} block="annoyed" footnote={t("usage.annoyed.footnote")}
      actions={<Select value={by} onChange={(event) => setBy(event.target.value as "bots" | "models")} aria-label={t("usage.history.groupBy")}>
        <option value="bots">{t("usage.history.byBot")}</option>
        <option value="models">{t("usage.history.byModel")}</option>
      </Select>}>
      <SettingsRows>
        {!view.messages ? <SettingsEmptyRow>{t("usage.annoyed.empty")}</SettingsEmptyRow> : view[by].slice(0, SHOWN).map((group) => {
          const bot = by === "bots" ? botOf(group) : undefined;
          return (
            <SettingRow key={group.key} title={title(group)} {...(bot ? { leading: <BotAvatar bot={bot} state="idle" size={22} animated={false} /> } : {})}
              tag={group.messages < ANNOYANCE_MIN_MESSAGES ? t("usage.annoyed.few") : undefined}
              subtitle={t("usage.annoyed.count", { annoyed: String(group.annoyed), count: String(group.messages) })}>
              <span data-usage-annoyed={group.key} className="text-[13px] leading-5 tabular-nums text-ink-secondary">{t("usage.annoyed.rate", { percent: rate(group) })}</span>
            </SettingRow>
          );
        })}
        {view.messages > 0 && <AnnoyanceCheckRow range={range} view={view} onChecked={() => setChecked((count) => count + 1)} />}
      </SettingsRows>
    </SettingsGroup>
  );
}
