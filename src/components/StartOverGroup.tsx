import { t } from "@/lib/i18n";
import { DeleteEverythingRow } from "./DeleteEverythingRow";
import { InertRow } from "./settings/inert";
import { SettingsGroup, SettingsRows } from "./SettingsPrimitives";

/** This app's Start over card. Another place's page keeps the row in place with no live button. */
export function StartOverGroup() {
  return (
    <SettingsGroup label={t("settings.startOver.group")} block="start-over">
      <SettingsRows>
        {window.ogb?.deleteEverything ? <DeleteEverythingRow /> : <InertRow title={t("settings.startOver.title")} subtitle={t("settings.startOver.subtitle")}
          control={<button type="button" className="ui-button" tabIndex={-1}>{t("settings.startOver.button")}</button>} />}
      </SettingsRows>
    </SettingsGroup>
  );
}
