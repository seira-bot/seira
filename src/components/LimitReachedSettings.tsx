import { useRef, useState } from "react";
import { api, useStore, type ConfigStatus } from "@/state/store";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { SavedResetSettings } from "./SavedResetSettings";
import { SettingRow, SettingsGroup, SettingsRows, Switch } from "./SettingsPrimitives";

interface LimitChoice {
  id: string;
  title: LocaleKey;
  line: LocaleKey;
  /** Undefined when this server does not have the setting. */
  on(config: ConfigStatus): boolean | undefined;
  patch(on: boolean): Partial<ConfigStatus>;
}

const CHOICES: readonly LimitChoice[] = [
  {
    id: "continue-after-limit", title: "settings.limitReached.continue", line: "settings.limitReached.continueLine",
    on: (config) => config.continueAfterLimit?.enabled, patch: (enabled) => ({ continueAfterLimit: { enabled } }),
  },
];

/** What Seira does by itself when an AI reaches its usage limit, one switch a row. */
export function LimitReachedSettings() {
  const { state } = useStore();
  const { config } = state;
  const choices = config ? CHOICES.flatMap((choice) => {
    const on = choice.on(config);
    return on === undefined ? [] : [{ choice, on }];
  }) : [];
  if (!choices.length) return null;
  return (
    <SettingsGroup label={t("settings.limitReached.title")} block="limit-reached">
      <SettingsRows>{choices.map(({ choice, on }) => <ChoiceRow key={choice.id} choice={choice} on={on} />)}<SavedResetSettings /></SettingsRows>
    </SettingsGroup>
  );
}

function ChoiceRow({ choice, on }: { choice: LimitChoice; on: boolean }) {
  const { dispatch } = useStore();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);
  const change = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setError("");
    try {
      const config = await api<ConfigStatus>("/api/config", { method: "PUT", body: JSON.stringify(choice.patch(!on)) });
      dispatch({ type: "configStatus", config });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("settings.limitReached.error"));
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };
  const lineId = `${choice.id}-line`;
  return (
    <SettingRow title={t(choice.title)} subtitle={<span id={lineId}>{t(choice.line)}</span>}
      message={error ? <span role="alert" className="text-danger">{error}</span> : saving ? <span role="status" className="sr-only">{t("settings.threads.saving")}</span> : undefined}>
      <Switch id={choice.id} checked={on} disabled={saving} aria-label={t(choice.title)} aria-describedby={lineId} onClick={() => void change()} />
    </SettingRow>
  );
}
