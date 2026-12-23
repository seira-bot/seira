import { t } from "@/lib/i18n";
import { useDeskStripState } from "@/state/use-desk-strip";

import { SettingRow, Switch } from "./SettingsPrimitives";

/** Settings' switch for the strip of pinned bots above other apps. The strip's own button turns it off too, and the row follows. */
export function DeskStripRow() {
  const state = useDeskStripState();
  if (!state) return null;
  const toggle = () => void window.ogb?.deskStrip?.set(!state.on).catch(() => {});
  return <div className="contents" data-settings-block="desk-strip"><SettingRow title={t("settings.deskStrip.title")} subtitle={t(state.supported ? "settings.deskStrip.subtitle" : "settings.deskStrip.unsupported")}>
    <Switch checked={state.on} disabled={!state.supported} aria-label={t("settings.deskStrip.title")} onClick={toggle} />
  </SettingRow></div>;
}
