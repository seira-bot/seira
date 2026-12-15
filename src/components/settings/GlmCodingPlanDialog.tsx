import { useState } from "react";
import { ExternalLink, Loader2 } from "lucide-react";
import { t } from "@/lib/i18n";
import { api, useStore, type InstanceInfo } from "@/state/store";
import { KEY_FIELD } from "../keys/KeyRow";
import { cleanKey, looksLikeKey } from "../keys/key-save";
import { SettingsDialog } from "./SettingsDialog";

export function GlmCodingPlanDialog({ onClose }: { onClose: () => void }) {
  const { dispatch } = useStore();
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState<InstanceInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const token = cleanKey(draft);
  const save = async () => {
    if (saving || !token) return;
    if (!looksLikeKey(token)) return setError(t("keys.notAKey"));
    setSaving(true);
    setError(null);
    try {
      const result: { instanceId: string; instances: InstanceInfo[] } = await api("/api/instances/claude-endpoint", {
        method: "POST", body: JSON.stringify({ preset: "zai-coding-plan", token }),
      });
      const added = result.instances.find((row) => row.instanceId === result.instanceId);
      if (!added) throw new Error();
      setDraft("");
      setSaved(added);
      dispatch({ type: "instances", instances: result.instances });
    } catch {
      setError(t("settings.glm.failed"));
    } finally {
      setSaving(false);
    }
  };

  if (saved) return (
    <SettingsDialog key="saved" title={t("settings.glm.title")} onClose={onClose}
      footer={<button type="button" data-autofocus="" className="ui-button ui-button-md ui-button-primary" onClick={onClose}>{t("common.done")}</button>}>
      <p role="status" className="text-[14px] leading-5 text-ink">
        {saved.snapshot.state === "available" ? t("settings.glm.saved") : t("settings.glm.install")}
      </p>
    </SettingsDialog>
  );

  return (
    <SettingsDialog title={t("settings.glm.title")} onClose={() => { if (!saving) onClose(); }}>
      <form className="flex flex-col gap-4" onSubmit={(event) => { event.preventDefault(); void save(); }}>
        <p className="text-[13px] leading-5 text-ink-secondary">{t("settings.glm.via")} {t("settings.glm.hint")}</p>
        <label className="flex flex-col gap-1.5 text-[13px] font-medium text-ink">
          {t("settings.glm.key")}
          <input className={KEY_FIELD} type="password" autoComplete="off" spellCheck={false} maxLength={4096}
            value={draft} disabled={saving} onChange={(event) => { setDraft(event.target.value); setError(null); }} />
        </label>
        <div className="flex flex-wrap gap-x-4 gap-y-2 text-[13px] text-accent-text">
          <a href="https://z.ai/manage-apikey/apikey-list" target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 hover:underline">
            {t("settings.glm.personal")}<ExternalLink size={13} aria-hidden="true" />
          </a>
          <a href="https://z.ai/manage-apikey/coding-plan/team/my-plan" target="_blank" rel="noopener noreferrer" className="inline-flex items-center gap-1 hover:underline">
            {t("settings.glm.team")}<ExternalLink size={13} aria-hidden="true" />
          </a>
        </div>
        {error && <p role="alert" className="text-[13px] text-danger">{error}</p>}
        <div className="flex justify-end gap-2">
          <button type="button" className="ui-button ui-button-md" onClick={onClose} disabled={saving}>{t("common.cancel")}</button>
          <button type="submit" className="ui-button ui-button-md ui-button-primary" disabled={!token || saving}>
            {saving && <Loader2 size={14} className="animate-spin" aria-hidden="true" />}{t("common.save")}
          </button>
        </div>
      </form>
    </SettingsDialog>
  );
}
