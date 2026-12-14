import { useState } from "react";
import { t } from "@/lib/i18n";
import { isStoreOpenCode, storeOpenCodeReady } from "@/lib/model-consent";
import { api, useStore, type ConfigStatus, type InstanceInfo } from "@/state/store";
import { OpenAiCompatUrl } from "./KeyPanels";
import { KeyRow } from "./KeyRow";

const providers = ["opencodeGo", "openai", "openrouter", "openaiCompat"] as const;
type Provider = typeof providers[number];

export function ProviderConsent({ id, instance }: { id: Provider; instance: InstanceInfo }) {
  const { state, dispatch, refreshInstances, refreshModels } = useStore();
  const url = instance.consentUrl;
  const [declined, setDeclined] = useState(false);
  const [saving, setSaving] = useState(false);
  const [failed, setFailed] = useState(false);
  if (!url) return null;
  const granted = state.config?.modelConsent?.[id] === url;
  const free = id === "opencodeGo";
  const model = free ? instance.models.options.find(option => option.id === instance.models.default)?.label ?? instance.models.default : instance.models.default;
  const refresh = async (configured: boolean) => {
    setFailed(false);
    try {
      if (configured && id === "openaiCompat") await refreshModels(id);
      else await refreshInstances({ reportErrors: true });
    } catch {
      setFailed(true);
    }
  };
  const setConsent = async (allow: boolean) => {
    setSaving(true);
    setFailed(false);
    try {
      await api(`/api/instances/${id}/model-consent`, { method: "POST", body: JSON.stringify({ url: allow ? url : null }) });
      const config = await api<ConfigStatus>("/api/config");
      dispatch({ type: "configStatus", config });
      await refresh(allow && Boolean(config[id]?.configured));
    } catch {
      setFailed(true);
    } finally {
      setSaving(false);
    }
  };
  const retry = async () => {
    setSaving(true);
    await refresh(false);
    setSaving(false);
  };
  return (
    <section data-model-consent={id} aria-label={instance.displayName} className="py-3">
      <div className="space-y-2 px-4">
        <h3 className="text-[14px] font-medium text-ink">{free ? t("modelConsent.openCode") : instance.displayName}</h3>
        {free && <p className="text-[13px] leading-[18px] text-ink-secondary">{t("modelConsent.openCodeAccess")}</p>}
        <p dir="ltr" className="break-all text-[12px] text-ink-secondary">{url}</p>
        {(!declined || granted) && <>
          {model && <p className="break-words text-[13px] text-ink">{t("modelConsent.model", { model })}</p>}
          <p className="text-[13px] leading-[18px] text-ink-secondary">{t("modelConsent.data", { provider: instance.displayName })}</p>
          {free && <p className="text-[13px] leading-[18px] text-ink">{t("modelConsent.openCodePrivacy")}</p>}
          <p className="text-[13px] leading-[18px] text-ink-secondary">{t("modelConsent.scope")}</p>
        </>}
        {free && saving && <p role="status" className="text-[13px] text-ink-secondary">{t("common.checking")}</p>}
        {free && granted && !saving && !failed && !storeOpenCodeReady(instance) && (
          <p role="status" className="text-[13px] text-ink-secondary">{t("modelConsent.noFreeModels")}</p>
        )}
        <div className="flex flex-wrap gap-2">
          {granted ? <>
            <button type="button" disabled={saving} className="ui-button" data-consent-revoke="" onClick={() => void setConsent(false)}>{t("modelConsent.revoke")}</button>
            {free && (failed || !storeOpenCodeReady(instance)) && (
              <button type="button" disabled={saving} className="ui-button" onClick={() => void retry()}>{t("common.checkAgain")}</button>
            )}
          </> : declined ? (
            <button type="button" className="ui-button" onClick={() => setDeclined(false)}>{t("modelConsent.review")}</button>
          ) : <>
            <button type="button" disabled={saving} className="ui-button" data-consent-decline="" onClick={() => setDeclined(true)}>{t("modelConsent.decline")}</button>
            <button type="button" disabled={saving} className="ui-button" data-consent-allow="" onClick={() => void setConsent(true)}>{t(free ? "modelConsent.allowOpenCode" : "modelConsent.allow")}</button>
          </>}
        </div>
        {failed && <p role="alert" className="text-[13px] text-danger">{t("modelConsent.error")}</p>}
      </div>
      {!free && (granted || state.config?.[id]?.configured) && <KeyRow id={id} removeOnly={!granted} onSaved={configured => void refresh(configured)} />}
    </section>
  );
}

export function MacAppStoreProviders() {
  const { state, refreshInstances } = useStore();
  return (
    <div data-store-providers="" className="divide-y divide-hairline/40 rounded-xl bg-card text-left">
      {providers.map(id => {
        const instance = state.instances.find(item => item.instanceId === id && (id === "opencodeGo" ? isStoreOpenCode(item) : item.driverKind === "openai-compat"));
        return instance?.consentUrl ? <ProviderConsent key={instance.consentUrl + id} id={id} instance={instance} /> : null;
      })}
      {state.config?.openaiCompat?.configured && state.instances.some(item => item.instanceId === "openaiCompat" && item.consentUrl) ? (
        <p className="px-4 py-3 text-[13px] text-ink-secondary">{t("modelConsent.changeAddress")}</p>
      ) : (
        <div className="px-4 py-3"><OpenAiCompatUrl onSaved={() => void refreshInstances()} /></div>
      )}
    </div>
  );
}
