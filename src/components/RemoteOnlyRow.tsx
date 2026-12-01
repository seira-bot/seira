import { useEffect, useState } from "react";

import { t } from "@/lib/i18n";
import type { RemoteOnlyState } from "../../electron/desktop-prefs.mjs";
import { SettingRow, Switch } from "./SettingsPrimitives";

/** Settings' switch for using this desktop only for its saved servers: This computer leaves the places list. */
export function RemoteOnlyRow() {
  const bridge = typeof window === "undefined" ? undefined : window.ogb?.remoteOnly;
  const [state, setState] = useState<RemoteOnlyState | null>(null);
  useEffect(() => {
    if (!bridge) return;
    let alive = true;
    void bridge.state().then((next) => { if (alive) setState(next); }).catch(() => {});
    return () => { alive = false; };
  }, [bridge]);
  if (!bridge || !state) return null;
  const blocked = !state.on && !state.available;
  const toggle = () => void bridge.set(!state.on).then(setState).catch(() => {});
  return <SettingRow title={t("settings.remoteOnly.title")} subtitle={blocked ? t("settings.remoteOnly.needsServer") : t("settings.remoteOnly.subtitle")}>
    <Switch checked={state.on} disabled={blocked} aria-label={t("settings.remoteOnly.title")} onClick={toggle} />
  </SettingRow>;
}
