import { useRef, useState } from "react";

import {
  MAX_SKILL_REVIEW_STEPS,
  MIN_SKILL_REVIEW_STEPS,
  skillAuthoringEnabled,
  skillReviewEnabled,
  skillReviewSteps,
  skillReviewUnavailableEngines,
} from "@/lib/feature-flags";
import { api, useStore, type ConfigStatus } from "@/state/store";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { t } from "@/lib/i18n";
import { MoreText, Segmented, SETTINGS_INLINE_INPUT, SettingRow, Switch } from "./SettingsPrimitives";

type ReviewOptions = Pick<NonNullable<ConfigStatus["features"]>,
  "skillReview" | "skillReviewSteps" | "skillReviewSuggest" | "skillReviewCorrections" | "skillReviewDailyLimit" | "skillReviewScope">;

function ReviewCount({ id, title, label, subtitle, unit, current, min, max, disabled, onSave }: {
  id: string; title: string; label: string; subtitle?: string; unit?: string; current: number;
  min: number; max: number; disabled: boolean; onSave: (count: number) => Promise<boolean>;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const valid = draft === null || (/^\d+$/.test(draft) && Number(draft) >= min && Number(draft) <= max);
  const commit = async () => {
    if (!valid || draft === null) return;
    if (Number(draft) === current || await onSave(Number(draft))) setDraft(null);
  };
  return (
    <SettingRow title={title} subtitle={subtitle}
      message={!valid && <span role="alert" className="text-danger">{t("settings.experimental.skillReviewStepsRange", { min, max })}</span>}>
      <input id={id} type="number" aria-label={label} min={min} max={max} step={1} inputMode="numeric"
        value={draft ?? String(current)} disabled={disabled} aria-invalid={!valid} className={SETTINGS_INLINE_INPUT}
        onChange={(event) => setDraft(event.target.value)} onBlur={() => void commit()}
        onKeyDown={(event) => {
          if (event.key === "Enter") event.currentTarget.blur();
          if (event.key === "Escape") { event.stopPropagation(); setDraft(null); }
        }} />
      {unit && <span className="text-[13px] leading-5 text-ink-secondary">{unit}</span>}
    </SettingRow>
  );
}

export function SkillReviewSettings() {
  const { state, dispatch } = useStore();
  const allowed = useOwnerOrAdmin();
  const authoring = skillAuthoringEnabled(state.config);
  const enabled = skillReviewEnabled(state.config);
  const features = state.config?.features;
  const corrections = features?.skillReviewCorrections !== false;
  const unavailable = skillReviewUnavailableEngines(state.bots, state.instances);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const inFlight = useRef(false);

  if (!allowed) return null;

  const save = async (patch: ReviewOptions) => {
    if (inFlight.current) return false;
    inFlight.current = true;
    setSaving(true);
    setError("");
    try {
      const config = await api<ConfigStatus>("/api/config", {
        method: "PATCH",
        body: JSON.stringify({ features: patch }),
      });
      dispatch({ type: "configStatus", config });
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t("settings.experimental.error"));
      return false;
    } finally {
      inFlight.current = false;
      setSaving(false);
    }
  };

  return (
    <div data-testid="skill-review-settings" className="contents">
      <SettingRow title={t("settings.experimental.skillReview")} tag={t("settings.early.tag")}
        subtitle={authoring ? <MoreText short={t("skills.learning.summary")} long={t("skills.learning.detail")} /> : t("settings.experimental.skillReviewNeedsAuthoring")}
        message={(unavailable.length > 0 || error) && <><SkillReviewEngineNote engines={unavailable} />{error && <span role="alert" className="text-danger">{error}</span>}</>}>
        <Switch checked={enabled} aria-label={t("settings.experimental.skillReviewAria")} disabled={saving || !authoring}
          onClick={() => void save({ skillReview: !enabled })} />
      </SettingRow>
      {enabled && <>
        <SettingRow title={t("skills.learning.mode")} subtitle={t("skills.learning.modeHint")}>
          <Segmented label={t("skills.learning.mode")} disabled={saving} value={features?.skillReviewSuggest ? "suggest" : "auto"}
            options={[{ value: "suggest", label: t("skills.learning.suggest") }, { value: "auto", label: t("settings.experimental.shareSkillsAuto") }]}
            onChange={(mode) => void save({ skillReviewSuggest: mode === "suggest" })} />
        </SettingRow>
        <SettingRow title={t("skills.learning.scope")} subtitle={t("skills.learning.scopeHint")}>
          <Segmented<"bot" | "project"> label={t("skills.learning.scope")} disabled={saving} value={features?.skillReviewScope ?? "bot"}
            options={[{ value: "bot", label: t("usage.history.byBot") }, { value: "project", label: t("skills.learning.project") }]}
            onChange={(skillReviewScope) => void save({ skillReviewScope })} />
        </SettingRow>
        <SettingRow title={t("skills.learning.corrections")}>
          <Switch aria-label={t("skills.learning.corrections")} checked={corrections} disabled={saving}
            onClick={() => void save({ skillReviewCorrections: !corrections })} />
        </SettingRow>
        <ReviewCount id="skill-review-steps" title={t("settings.experimental.skillReviewStepsTitle")}
          label={t("settings.experimental.skillReviewSteps")} unit={t("settings.experimental.skillReviewStepsUnit")}
          min={MIN_SKILL_REVIEW_STEPS} max={MAX_SKILL_REVIEW_STEPS} current={skillReviewSteps(state.config)}
          disabled={saving} onSave={(skillReviewSteps) => save({ skillReviewSteps })} />
        <ReviewCount id="skill-review-daily" title={t("skills.learning.daily")} label={t("skills.learning.daily")}
          subtitle={t("skills.learning.dailyHint")} min={0} max={100} current={features?.skillReviewDailyLimit ?? 0}
          disabled={saving} onSave={(skillReviewDailyLimit) => save({ skillReviewDailyLimit })} />
      </>}
    </div>
  );
}

export function SkillReviewEngineNote({ engines }: { engines: readonly string[] }) {
  if (!engines.length) return null;
  return (
    <span className="block" data-testid="skill-review-engine-note">
      {t("settings.experimental.skillReviewNoEngine", { engines: engines.join(", ") })}
    </span>
  );
}
