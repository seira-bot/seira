import { useRef, useState } from "react";
import { ChevronDown, ChevronUp, X } from "lucide-react";
import { api, useStore, type ConfigStatus, type InstanceInfo, type ModelSelection } from "@/state/store";
import { knownInstances } from "@/state/known-instances";
import { memberStatus, usableModels } from "@/lib/ai-pool";
import { useEngineLimits } from "@/lib/limit-resets";
import { t } from "@/lib/i18n";
import { iconButton, StatusLine } from "./AiPoolMembers";
import { InstanceProviderMark } from "./ProviderIcons";
import { LearnMore, SettingRow, SettingsRows, Switch } from "./SettingsPrimitives";
import { Select } from "./Select";

/** As many as the server keeps: the first backup and four later ones. */
const MAX_BACKUPS = 5;

const offered = (instance: InstanceInfo) => usableModels(instance).filter((model) => instance.snapshot.authenticated !== false || model.custom);

/** Backup model: one card with the backups in the order they are tried. Every change saves at once (§6.11); turning it
 * on saves when the first backup is added. The rows show only while the switch is on. */
export function AutomaticRecoverySettings() {
  const { state, dispatch } = useStore();
  const limits = useEngineLimits();
  const [draft, setDraft] = useState<{ enabled: boolean; backups: ModelSelection[] } | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const [more, setMore] = useState(false);
  const inFlight = useRef(false);
  const config = state.config?.automaticRecovery;
  const saved = { enabled: config?.enabled ?? false, backups: config?.backup ? [config.backup, ...(state.config?.automaticRecoveryLaterBackups ?? [])] : [] };
  const { enabled, backups } = draft ?? saved;
  const now = Date.now();
  const taken = (instanceId: string, model: string, except = -1) => backups.some((entry, at) => at !== except && entry.instanceId === instanceId && entry.model === model);
  const free = (instance: InstanceInfo) => {
    const models = offered(instance).filter((model) => !taken(instance.instanceId, model.id));
    return models.find((model) => model.id === instance.models.default) ?? models[0];
  };
  const save = async (next: { enabled: boolean; backups: ModelSelection[] }) => {
    const [backup, ...later] = next.backups;
    // The server checks the later backups when they are sent, so one that is gone must not block the switch.
    const laterChanged = JSON.stringify(later) !== JSON.stringify(saved.backups.slice(1));
    inFlight.current = true;
    setSaving(true);
    setError("");
    try {
      const status = await api<ConfigStatus>("/api/config", {
        method: "PUT",
        body: JSON.stringify({ automaticRecovery: { enabled: next.enabled, ...(backup ? { backup } : {}) }, ...(laterChanged ? { automaticRecoveryLaterBackups: later } : {}) }),
      });
      dispatch({ type: "configStatus", config: status });
      setDraft(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("settings.recovery.error"));
      if (saved.backups.length > 0) setDraft(null);
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };
  const change = (next: { enabled: boolean; backups: ModelSelection[] }) => {
    if (inFlight.current) return;
    setDraft(next);
    setError("");
    if (!next.enabled || next.backups.length > 0) void save(next);
  };
  const setBackups = (next: ModelSelection[]) => change({ enabled: next.length > 0, backups: next });
  const move = (index: number, by: -1 | 1) => {
    const order = [...backups];
    [order[index], order[index + by]] = [order[index + by]!, order[index]!];
    setBackups(order);
  };
  const status = error ? <span role="alert" className="text-danger">{error}</span>
    : saving ? <span role="status">{t("settings.threads.saving")}</span>
    : enabled && backups.length === 0 ? t("settings.recovery.required") : undefined;
  const engines = state.instances.filter((instance) => instance.snapshot.state === "available" && !instance.policy);
  return (
    <SettingsRows selectWidth={200}>
      <SettingRow title={t("settings.recovery.enable")}
        subtitle={<span id="automatic-recovery-help">{t("settings.recovery.inOrder")}{" "}<LearnMore onClick={() => setMore((open) => !open)} /></span>}
        message={more || status ? <span data-recovery-more="" className="flex flex-col gap-1">
          {more && <>
            <span id="automatic-recovery-scope">{t("settings.recovery.once")}</span>
            <span>{t("settings.recovery.limitToo")}</span>
            <span>{t("settings.recovery.scopeHanded")}</span>
            <span id="automatic-recovery-own">{t("settings.recovery.ownBackups")}</span>
            <span>{t("settings.recovery.charges")}</span>
          </>}
          {status}
        </span> : undefined}>
        <Switch id="automatic-recovery-enabled" checked={enabled} disabled={saving || !state.config} aria-label={t("settings.recovery.enable")}
          aria-describedby="automatic-recovery-help" onClick={() => change({ enabled: !enabled, backups })} />
      </SettingRow>
      {enabled && backups.map((entry, index) => {
        const instance = state.instances.find((candidate) => candidate.instanceId === entry.instanceId);
        const described = instance ?? knownInstances(state).find((candidate) => candidate.instanceId === entry.instanceId);
        const name = described?.displayName ?? entry.instanceId;
        const models = instance ? offered(instance) : [];
        const limit = limits.find((candidate) => candidate.engine === entry.instanceId);
        return (
          <SettingRow key={`${entry.instanceId}\u0000${entry.model}`} title={`${index + 1}. ${name}`}
            leading={described ? <InstanceProviderMark instance={described} size={18} /> : undefined}
            subtitle={<StatusLine status={memberStatus(instance, limit, 0, now, !instance && described !== undefined)} limit={limit} />}>
            <Select id={`automatic-recovery-model-${index}`} aria-label={t("settings.aiPool.modelFor", { name })} value={entry.model} disabled={saving || models.length === 0}
              onChange={(event) => setBackups(backups.map((other, at) => at === index ? { instanceId: entry.instanceId, model: event.target.value } : other))}>
              {!models.some((model) => model.id === entry.model) && <option value={entry.model} disabled>{t("settings.recovery.unavailable", { name: entry.model })}</option>}
              {models.map((model) => <option key={model.id} value={model.id} disabled={taken(entry.instanceId, model.id, index)}>{model.label}</option>)}
            </Select>
            <button type="button" className={iconButton} disabled={saving || index === 0} aria-label={t("settings.aiPool.moveUp", { name })} onClick={() => move(index, -1)}><ChevronUp size={14} aria-hidden="true" /></button>
            <button type="button" className={iconButton} disabled={saving || index === backups.length - 1} aria-label={t("settings.aiPool.moveDown", { name })} onClick={() => move(index, 1)}><ChevronDown size={14} aria-hidden="true" /></button>
            <button type="button" className={iconButton} disabled={saving} aria-label={t("settings.aiPool.remove", { name })} onClick={() => setBackups(backups.filter((_, at) => at !== index))}><X size={14} aria-hidden="true" /></button>
          </SettingRow>
        );
      })}
      {enabled && backups.length < MAX_BACKUPS && <SettingRow title={t("settings.recovery.add")}>
        <Select id="automatic-recovery-engine" aria-label={t("settings.recovery.add")} value="" disabled={saving}
          onChange={(event) => {
            const instance = engines.find((candidate) => candidate.instanceId === event.target.value), model = instance && free(instance);
            if (model) setBackups([...backups, { instanceId: instance.instanceId, model: model.id }]);
          }}>
          <option value="">{t("settings.recovery.chooseEngine")}</option>
          {engines.map((instance) => <option key={instance.instanceId} value={instance.instanceId} disabled={!free(instance)}>{instance.displayName}</option>)}
        </Select>
      </SettingRow>}
    </SettingsRows>
  );
}
