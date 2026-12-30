import { useEffect, useState } from "react";
import { t } from "@/lib/i18n";
import { fetchRunReview, saveRunReview } from "@/lib/usage-trace";
import { useStore } from "@/state/store";
import type { RunReviewSettings } from "../../../shared/usage-flags";
import { Select } from "../Select";
import { SettingRow, SettingsGroup, SettingsRows, Switch } from "../SettingsPrimitives";

/** The owner's "Review wasteful runs": off by default; on, a run that needs a look in Spending offers Review & improve. */
export function RunReviewSection() {
  const { state } = useStore();
  const [view, setView] = useState<RunReviewSettings | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    fetchRunReview().then((next) => { if (live) setView(next); }, () => { if (live) setView(null); });
    return () => { live = false; };
  }, []);
  if (!view) return null;
  const save = (patch: Partial<RunReviewSettings>) => {
    const before = view;
    setFailed(false);
    setView({ ...view, ...patch });
    saveRunReview(patch).then(setView, () => { setView(before); setFailed(true); });
  };
  return (
    <SettingsGroup label={t("runReview.title")} block="run-review" footnote={view.on && view.causes ? `${t("runReview.footnoteCauses")} ${t("runReview.footnoteEngines")}` : t("runReview.footnote")}>
      <SettingsRows selectWidth={200}>
        <SettingRow title={t("runReview.switch")} subtitle={t("runReview.switchHint")} message={failed ? <span role="alert">{t("runReview.saveFailed")}</span> : undefined}>
          <Switch checked={view.on} aria-label={t("runReview.switch")} data-run-review-switch="" onClick={() => save({ on: !view.on })} />
        </SettingRow>
        {view.on && (
          <SettingRow title={t("runReview.writer")}>
            <Select value={view.writer ?? ""} aria-label={t("runReview.writer")} data-run-review-writer="" onChange={(event) => save({ writer: event.target.value || null })}>
              <option value="">{t("runReview.runBot")}</option>
              {state.bots.filter((bot) => !bot.hidden).map((bot) => <option key={bot.id} value={bot.id}>{bot.name}</option>)}
            </Select>
          </SettingRow>
        )}
        {view.on && (
          <SettingRow title={t("runReview.causes")} subtitle={t("runReview.causesHint")}>
            <Switch checked={view.causes} aria-label={t("runReview.causes")} data-run-review-causes="" onClick={() => save({ causes: !view.causes })} />
          </SettingRow>
        )}
      </SettingsRows>
    </SettingsGroup>
  );
}
