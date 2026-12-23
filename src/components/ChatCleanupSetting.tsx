import { useEffect, useRef, useState } from "react";

import { t } from "@/lib/i18n";
import { api, useStore, type ConfigStatus } from "@/state/store";
import { CLEANUP_AGES, type CleanupAge, type HistoryPreview } from "../../shared/storage-report";
import { HistoryFound } from "./ClearHistory";
import { ConfirmDialog } from "./ConfirmDialog";
import { Select } from "./Select";
import { SettingRow } from "./SettingsPrimitives";

/** Removes conversations by itself once nobody used them for some days. Off unless chosen; an age that takes more than
 * the one before is confirmed with what goes at once. */
export function ChatCleanupSetting() {
  const { state, dispatch } = useStore();
  const saved = state.config?.threads?.cleanupDays ?? null;
  const [asked, setAsked] = useState<CleanupAge | null>(null);
  const [preview, setPreview] = useState<HistoryPreview | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const select = useRef<HTMLSelectElement>(null);

  useEffect(() => {
    if (asked === null) return;
    let live = true;
    setPreview(null);
    api(`/api/storage/cleanup?days=${asked}`)
      .then((body) => { if (live) setPreview(body as HistoryPreview); })
      .catch((cause) => { if (live) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { live = false; };
  }, [asked]);

  const save = async (days: CleanupAge | null) => {
    setSaving(true);
    setError("");
    try {
      const config: ConfigStatus = await api("/api/config", { method: "PUT", body: JSON.stringify({ threads: { cleanupDays: days } }) });
      dispatch({ type: "configStatus", config });
      setAsked(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };
  const choose = (value: string) => {
    const days = CLEANUP_AGES.find((age) => String(age) === value) ?? null;
    setError("");
    if (days === null || (saved !== null && days > saved)) void save(days);
    else if (days !== saved) setAsked(days);
  };

  if (!state.config) return null;
  return <>
    <SettingRow title={t("settings.chatCleanup.title")} subtitle={t("settings.chatCleanup.help")}
      message={error && asked === null ? <span role="alert" className="text-danger">{error}</span> : undefined}>
      <Select ref={select} data-chat-cleanup value={saved ?? ""} disabled={saving} aria-label={t("settings.chatCleanup.title")} onChange={(event) => choose(event.target.value)}>
        <option value="">{t("settings.chatCleanup.never")}</option>
        {CLEANUP_AGES.map((days) => <option key={days} value={days}>{t("settings.chatCleanup.after", { days })}</option>)}
      </Select>
    </SettingRow>
    <ConfirmDialog open={asked !== null} pending={saving} confirmDisabled={!preview} returnFocusRef={select}
      title={t("settings.chatCleanup.confirmTitle", { days: asked ?? 0 })} confirmLabel={t("settings.chatCleanup.confirm")}
      onCancel={() => { if (!saving) { setAsked(null); setError(""); } }} onConfirm={() => void save(asked)}
      body={<span className="flex flex-col gap-3">
        <span>{t("settings.chatCleanup.body")}</span>
        <HistoryFound preview={preview} error={error} none={t("settings.chatCleanup.none")} />
      </span>} />
  </>;
}
