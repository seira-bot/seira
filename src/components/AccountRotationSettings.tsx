import { useRef, useState } from "react";
import { api, useStore, type ConfigStatus } from "@/state/store";
import { takesTurns } from "@/lib/engine-rail";
import { t } from "@/lib/i18n";
import { otherSignInOfSameSubscription, ROTATION_WARNING, rotatesAccounts } from "../../shared/limit-backup";
import { ConfirmDialog } from "./ConfirmDialog";
import { SettingRow, SettingsRows, Switch } from "./SettingsPrimitives";

/** Rotate accounts: off until the person reads the warning and agrees to it. Turning it off needs no question. */
export function AccountRotationSettings() {
  const { state, dispatch } = useStore();
  const [asking, setAsking] = useState(false);
  const [agreed, setAgreed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const switchRef = useRef<HTMLButtonElement>(null);
  const on = rotatesAccounts(state.config?.accountRotation);
  const plans = state.instances.filter((instance) => !instance.policy && instance.snapshot.state === "available" && instance.snapshot.authenticated !== false && takesTurns(instance));
  const rotating = plans.filter((instance) => plans.some((other) => otherSignInOfSameSubscription(instance, other)));
  const save = async (enabled: boolean) => {
    setSaving(true);
    setError("");
    try {
      const config = await api<ConfigStatus>("/api/config", {
        method: "PUT",
        body: JSON.stringify({ accountRotation: enabled ? { enabled, accepted: ROTATION_WARNING } : { enabled } }),
      });
      dispatch({ type: "configStatus", config });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("settings.rotation.error"));
    } finally {
      setSaving(false);
      setAsking(false);
    }
  };
  const ask = () => {
    setAgreed(false);
    setAsking(true);
  };
  const message = error ? <span role="alert" className="text-danger">{error}</span>
    : on ? <span data-account-rotation-status="">{rotating.length > 0
      ? t("settings.rotation.accounts", { names: rotating.map((instance) => instance.displayName).join(", ") })
      : t("settings.rotation.needSecond")}</span> : undefined;
  return (
    <SettingsRows>
      <SettingRow title={t("settings.rotation.title")} tag={t("settings.rotation.experimental")}
        subtitle={<span id="account-rotation-help">{t("settings.rotation.line")}</span>} message={message}>
        <Switch ref={switchRef} id="account-rotation-enabled" checked={on} disabled={saving || !state.config} aria-label={t("settings.rotation.title")}
          aria-describedby="account-rotation-help" onClick={() => on ? void save(false) : ask()} />
      </SettingRow>
      <ConfirmDialog open={asking} title={t("settings.rotation.warnTitle")} confirmLabel={t("settings.rotation.turnOn")} cancelLabel={t("settings.rotation.keepOff")}
        pending={saving} confirmDisabled={!agreed} returnFocusRef={switchRef} onCancel={() => setAsking(false)} onConfirm={() => void save(true)}
        body={<span className="flex flex-col gap-2">
          <span>{t("settings.rotation.warnTerms")}</span>
          <span>{t("settings.rotation.warnAccounts")}</span>
          <span>{t("settings.rotation.warnClaude")}</span>
          <label className="flex cursor-pointer items-start gap-2 text-ink">
            <input id="account-rotation-agree" type="checkbox" className="mt-1 accent-accent" checked={agreed} disabled={saving} onChange={(event) => setAgreed(event.target.checked)} />
            <span>{t("settings.rotation.agree")}</span>
          </label>
        </span>} />
    </SettingsRows>
  );
}
