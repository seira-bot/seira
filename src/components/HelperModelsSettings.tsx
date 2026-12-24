import { useEffect, useRef, useState } from "react";
import { api, useStore, type InstanceInfo } from "@/state/store";
import { knownInstances } from "@/state/known-instances";
import { helperTasksEnabled } from "@/lib/feature-flags";
import {
  allowedModels, allowsAll, helperModelOptions, helperProviders, MAX_HELPER_MODELS, removedProviders, sameChoice, takesBack, withAll, withModel, withoutProvider, type HelperModel,
} from "@/lib/helper-models";
import { t } from "@/lib/i18n";
import { modelOptionLabel } from "@/lib/model-label";
import { SIMPLE_SEARCH_AFTER } from "@/lib/simple-model-menu";
import { useOwnerOrAdmin } from "@/lib/use-owner-or-admin";
import { InstanceProviderMark } from "./ProviderIcons";
import { SETTINGS_INPUT, SettingRow, SettingsFoldRow, SettingsFormFoot, SettingsGroup, SettingsRows } from "./SettingsPrimitives";

const PATH = "/api/subagent-groups/models";

/** Which AI providers and models the person allows for the helper tasks they approve. */
export function HelperModelsSettings() {
  const { state } = useStore();
  return helperTasksEnabled(state.config) ? <HelperModels /> : null;
}

function HelperModels() {
  const { state, dispatch, refreshInstances } = useStore();
  const admin = useOwnerOrAdmin() === true;
  const [saved, setSaved] = useState<HelperModel[] | null>(null);
  const [draft, setDraft] = useState<HelperModel[]>([]);
  const [attempt, setAttempt] = useState(0);
  const [loadFailed, setLoadFailed] = useState(false);
  const [phase, setPhase] = useState<"idle" | "saving" | "saved" | "failed">("idle");
  const [open, setOpen] = useState<string | null>(null);
  const inFlight = useRef(false);
  const saveButton = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    let live = true;
    // Without a list of the providers that are here, every chosen one would look removed.
    Promise.all([api<{ models: HelperModel[] }>(PATH), refreshInstances({ cached: true, reportErrors: true })]).then(
      ([{ models }]) => { if (live) { setSaved(models); setDraft(models); } },
      () => { if (live) setLoadFailed(true); },
    );
    return () => { live = false; };
  }, [attempt, refreshInstances]);

  const group = (children: React.ReactNode) => (
    <SettingsGroup label={t("settings.helperModels.title")} block="helper-models" description={t("settings.helperModels.line")} footnote={t("settings.helperModels.own")}>
      {children}
    </SettingsGroup>
  );
  if (!saved) {
    return group(
      <SettingsRows>
        {loadFailed ? (
          <div role="alert" className="flex min-h-11 items-center gap-3 px-4 py-3 text-[13px] leading-[18px] text-ink-secondary">
            <span className="min-w-0 flex-1">{t("settings.helperModels.loadFailed")}</span>
            <button type="button" onClick={() => { setLoadFailed(false); setAttempt((count) => count + 1); }} className="ui-button ui-button-md ui-button-pill">{t("common.tryAgain")}</button>
          </div>
        ) : <div role="status" className="flex min-h-11 items-center px-4 py-3 text-[13px] leading-[18px] text-ink-secondary">{t("settings.helperModels.loading")}</div>}
      </SettingsRows>,
    );
  }

  const known = knownInstances(state);
  const chosen = [...saved, ...draft];
  const providers = helperProviders(state.instances, known, chosen);
  const removed = removedProviders(known, draft);
  const changed = !sameChoice(saved, draft);
  const tooMany = draft.length > MAX_HELPER_MODELS;
  const change = (next: HelperModel[]) => { setDraft(next); setPhase((now) => (now === "saving" ? now : "idle")); };
  const save = async () => {
    if (inFlight.current || !changed || tooMany) return;
    inFlight.current = true;
    setPhase("saving");
    try {
      const { models } = await api<{ models: HelperModel[] }>(PATH, { method: "PUT", body: JSON.stringify({ models: draft }) });
      setSaved(models);
      setDraft((current) => (current === draft ? models : current));
      setPhase("saved");
    } catch {
      setPhase("failed");
      void refreshInstances({ cached: true });
    } finally {
      inFlight.current = false;
    }
  };
  const warning = tooMany ? t("settings.helperModels.tooMany", { max: MAX_HELPER_MODELS })
    : takesBack(saved, draft, known) ? t("settings.helperModels.takesBack") : "";

  return group(
    <SettingsRows icons>
      {saved.length === 0 && <div data-helper-models-none="" className="flex min-h-11 items-center px-4 py-3 text-[13px] leading-[18px] text-ink">{t("settings.helperModels.none")}</div>}
      {removed.map((id) => (
        <SettingRow key={id} title={t("settings.helperModels.removed")} subtitle={<span className="wrap-anywhere">{id}</span>} leading={null}>
          <button type="button" data-helper-provider-removed={id} aria-label={t("settings.helperModels.takeOutNamed", { name: id })} className="ui-button ui-button-md ui-button-pill"
            onClick={() => { change(withoutProvider(draft, id)); saveButton.current?.focus(); }}>
            {t("settings.helperModels.takeOut")}
          </button>
        </SettingRow>
      ))}
      {providers.map((instance) => (
        <SettingsFoldRow key={instance.instanceId} id={`helper-models-${instance.instanceId}`} title={instance.displayName} value={summary(draft, instance.instanceId)}
          leading={<InstanceProviderMark instance={instance} size={18} />}
          open={open === instance.instanceId} onToggle={() => setOpen((id) => (id === instance.instanceId ? null : instance.instanceId))}>
          <ModelChoice instance={instance} draft={draft} chosen={chosen} onChange={change} />
        </SettingsFoldRow>
      ))}
      {providers.length === 0 && (
        <div className="flex min-h-11 items-center gap-3 px-4 py-3 text-[13px] leading-[18px] text-ink-secondary">
          <span className="min-w-0 flex-1">{t("settings.helperModels.noProvider")}</span>
          {admin && <button type="button" className="ui-button ui-button-md ui-button-pill" onClick={() => dispatch({ type: "toggleAppSettings", open: true, section: "engines" })}>{t("settings.helperModels.openProviders")}</button>}
        </div>
      )}
      <div role="status" className="px-4 py-3 text-[13px] leading-[18px] text-ink empty:sr-only">{warning}</div>
      <SettingsFormFoot status={phase === "failed" ? <span role="alert" className="text-danger">{t("settings.helperModels.saveFailed")}</span>
        : <span role="status">{phase === "saving" ? t("common.saving") : phase === "saved" && !changed ? t("common.saved") : ""}</span>}>
        {changed && <button type="button" data-helper-models-discard="" className="ui-button ui-button-md ui-button-pill" disabled={phase === "saving"}
          onClick={() => { change(saved); saveButton.current?.focus(); }}>{t("settings.helperModels.discard")}</button>}
        <button ref={saveButton} type="button" data-helper-models-save="" aria-disabled={!changed || tooMany || phase === "saving"} onClick={() => void save()}
          className="ui-button ui-button-md ui-button-pill ui-button-primary aria-disabled:cursor-default aria-disabled:opacity-50">{t("common.save")}</button>
      </SettingsFormFoot>
    </SettingsRows>,
  );
}

function summary(draft: readonly HelperModel[], instanceId: string): string {
  if (allowsAll(draft, instanceId)) return t("settings.helperModels.all");
  const count = allowedModels(draft, instanceId).length;
  if (count === 0) return t("settings.helperModels.notAllowed");
  return count === 1 ? t("settings.helperModels.countOne") : t("settings.helperModels.count", { count });
}

function ModelChoice({ instance, draft, chosen, onChange }: { instance: InstanceInfo; draft: HelperModel[]; chosen: readonly HelperModel[]; onChange: (next: HelperModel[]) => void }) {
  const [query, setQuery] = useState("");
  const { instanceId, displayName: name } = instance;
  const all = allowsAll(draft, instanceId);
  const picked = new Set(allowedModels(draft, instanceId));
  const options = helperModelOptions(instance, chosen).map((option) => ({ ...option, label: modelOptionLabel(option) }));
  const wanted = query.trim().toLowerCase();
  const shown = options.filter(({ id, label }) => !wanted || id.toLowerCase().includes(wanted) || label.toLowerCase().includes(wanted));
  return (
    <fieldset data-helper-models-of={instanceId} className="flex min-w-0 flex-col px-4 py-2 sm:ps-15">
      <legend className="sr-only">{t("settings.helperModels.modelsOf", { name })}</legend>
      <CheckRow label={t("settings.helperModels.all")} hint={t("settings.helperModels.allLine")} checked={all} onChange={(on) => onChange(withAll(draft, instanceId, on))} />
      {!all && options.length > SIMPLE_SEARCH_AFTER && (
        <input type="search" dir="auto" value={query} onChange={(event) => setQuery(event.target.value)} className={`${SETTINGS_INPUT} my-1`}
          aria-label={t("settings.helperModels.search", { name })} placeholder={t("settings.search")} />
      )}
      {!all && (
        <div className="-mx-1 flex max-h-85 flex-col overflow-y-auto px-1">
          {shown.map(({ id, label, repeated, gone }) => (
            <CheckRow key={id} label={label} hint={gone ? t("settings.helperModels.gone") : repeated ? id : undefined} checked={picked.has(id)}
              onChange={(on) => onChange(withModel(draft, instanceId, id, on))} />
          ))}
          {shown.length === 0 && options.length > 0 && <p role="status" className="py-2 text-[13px] leading-[18px] text-ink-secondary">{t("settings.helperModels.noMatch")}</p>}
        </div>
      )}
    </fieldset>
  );
}

function CheckRow({ label, hint, checked, onChange }: { label: string; hint?: string; checked: boolean; onChange: (on: boolean) => void }) {
  return (
    <label className="flex min-h-8 cursor-pointer items-start gap-3 py-1.5 text-[13px] leading-[18px] text-ink touch:min-h-11 touch:py-3">
      <input type="checkbox" className="mt-0.5 size-3.5 shrink-0 cursor-pointer accent-accent" checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <span dir="auto" className="min-w-0 flex-1 wrap-anywhere">{label}{hint && <span className="block text-[12px] leading-4 text-ink-secondary">{hint}</span>}</span>
    </label>
  );
}
