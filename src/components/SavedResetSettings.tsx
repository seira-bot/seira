import { useRef, useState } from "react";
import { api, useStore, type ConfigStatus } from "@/state/store";
import { t } from "@/lib/i18n";
import { Segmented, SettingRow, Switch } from "./SettingsPrimitives";

type Saved = NonNullable<ConfigStatus["savedCodexResets"]>;
const KEEP = ["0", "1", "2"] as const;

/** Rows of "When a limit is reached": whether bots may spend a saved Codex reset, and how many stay. Only with Codex set up. */
export function SavedResetSettings() {
  const { state, dispatch } = useStore();
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState<{ row: "use" | "keep"; why: string }>();
  const inFlight = useRef(false);
  const saved = state.config?.savedCodexResets;
  if (!saved || !state.instances.some((instance) => instance.driverKind === "codex")) return null;
  const save = async (row: "use" | "keep", savedCodexResets: Saved) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSaving(true);
    setFailed(undefined);
    try {
      dispatch({ type: "configStatus", config: await api<ConfigStatus>("/api/config", { method: "PUT", body: JSON.stringify({ savedCodexResets }) }) });
    } catch (cause) {
      setFailed({ row, why: cause instanceof Error ? cause.message : t("settings.savedResets.error") });
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };
  const message = (row: "use" | "keep") => failed?.row === row ? <span role="alert" className="text-danger">{failed.why}</span> : undefined;
  return <>
    <SettingRow title={t("settings.savedResets.use")} subtitle={<span id="use-saved-resets-line">{t("settings.savedResets.useLine")}</span>} message={message("use")}>
      <Switch id="use-saved-resets" checked={saved.enabled} disabled={saving} aria-label={t("settings.savedResets.use")} aria-describedby="use-saved-resets-line"
        onClick={() => void save("use", { ...saved, enabled: !saved.enabled })} />
    </SettingRow>
    {saved.enabled && <SettingRow title={t("settings.savedResets.keep")} subtitle={t("settings.savedResets.keepLine")} message={message("keep")}>
      <Segmented value={KEEP[saved.keep ?? 0]} label={t("settings.savedResets.keep")} disabled={saving} options={KEEP.map((value) => ({ value, label: value }))}
        onChange={(value) => void save("keep", { ...saved, keep: Number(value) as Saved["keep"] })} />
    </SettingRow>}
  </>;
}
