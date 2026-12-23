import { useEffect, useRef, useState, type ReactNode } from "react";
import { Check, Loader2, RefreshCw, TriangleAlert } from "lucide-react";

import { api, useStore, type InstanceInfo } from "@/state/store";
import { EngineCard, EngineSections, RefreshEngines, engineReady } from "./EngineLibrary";
import { cn } from "@/lib/cn";
import { useMenuMotion } from "./MenuMotion";
import { t } from "@/lib/i18n";
import type { LocaleKey } from "@/locales";
import { ApiKeyEngineManage, EngineSetup, EngineUpdateNotice, EngineWarningNotice } from "./EngineSetup";
import { AppCopyNotice } from "./EngineAppCopy";
import { forgetAppCopySwitches } from "@/state/engine-install";
import { AccountsCard, AddAccount, accountGroupOf } from "./EngineAccounts";
import { groupedAccounts, listedProviders } from "./settings/pages/settings-providers";
import { AddProvider, ProviderUsage } from "./settings/pages/SettingsProviderTools";
import { GlmCodingPlanDialog } from "./settings/GlmCodingPlanDialog";
import { ProviderMenu, ProviderOffStatus } from "./ProviderMenu";
import { blockedUses, ProviderBlockers } from "./ProviderBlockers";
import type { ProviderUse } from "../../shared/provider-uses";
import { ClaudeEndpoints, CodexEndpoints } from "./ClaudeEndpoints";
import { ClaudeBedrockEndpoints } from "./ClaudeBedrock";
import { DEVICE_SIGN_IN_COPY, deviceSignInProvider } from "./DeviceSignIn";
import { AntigravityFreeSpace } from "./AntigravityFreeSpace";
import { CacheKeepWarmSettings } from "./CacheKeepWarmSettings";
import { ConfirmDialog } from "./ConfirmDialog";
import { Select } from "./Select";
import { SettingsFoldRow, SettingsGroup, SettingsRows, StatusDot } from "./SettingsPrimitives";
import { OllamaModels, ollamaShortStatus } from "./OllamaStatusLine";
import { isAddedServer } from "@/lib/openai-compat-endpoints";
import { MacAppStoreProviders } from "./keys/MacAppStoreProviders";
import { InstanceProviderMark } from "./ProviderIcons";
import { SettingsProviderMark } from "./settings/SettingsProviderMark";
import { HiddenEngines, HiddenProviderRows, useHiddenProviders } from "./HiddenProviders";
import { AdminOnly } from "./AdminOnly";

export { HiddenEngines };

interface ProbeResult {
  ok: boolean;
  version?: string;
  message?: string;
}

function CustomPicker({ instance, cliDefault, onClose, onSaved }: {
  instance: InstanceInfo;
  cliDefault?: string;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [candidates, setCandidates] = useState<string[] | null>(instance.cliCandidates ?? null);
  // Starts empty: a select whose value names a missing option shows the placeholder yet still holds that value.
  const [selected, setSelected] = useState<string>("");
  const [manual, setManual] = useState<string>(
    instance.cli && !(instance.cliCandidates ?? []).includes(instance.cli) ? instance.cli : "",
  );
  const [probing, setProbing] = useState(false);
  const [probe, setProbe] = useState<ProbeResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const fetchedRef = useRef(false);

  useEffect(() => {
    if (fetchedRef.current) return;
    fetchedRef.current = true;
    api(`/api/cli-candidates?name=${encodeURIComponent(cliDefault ?? "")}`)
      .then(({ candidates: found }: { candidates: string[] }) => {
        setCandidates(found);
        if (!instance.cli) return;
        if (found.includes(instance.cli)) setSelected(instance.cli);
        else setManual(instance.cli);
      })
      .catch(() => setCandidates((prev) => prev ?? []));
  }, [cliDefault, instance.cli]);

  const value = manual.trim() || selected;
  const dirty = value !== (instance.cli ?? "");
  const busy = probing || saving;

  useEffect(() => {
    setProbe(null);
  }, [value]);

  const persist = () => {
    if (busy || !value || !dirty) return;
    setSaving(true);
    setError(null);
    const committed = value;
    api(`/api/instances/${encodeURIComponent(instance.instanceId)}`, {
      method: "PATCH",
      body: JSON.stringify({ cli: committed }),
    })
      .then(() => Promise.resolve(onSaved()).catch(() => {}))
      .then(onClose)
      .catch((e) => setError(e.message))
      .finally(() => setSaving(false));
  };

  const save = () => {
    if (busy || !value || !dirty) return;
    setProbing(true);
    setError(null);
    api("/api/cli-test", {
      method: "POST",
      body: JSON.stringify({ cli: value, driver: instance.driverKind }),
    })
      .then((result: ProbeResult) => {
        setProbe(result);
        if (result.ok) persist();
      })
      .catch((e) => setError(e.message))
      .finally(() => setProbing(false));
  };

  return (
    <div className="mt-2.5 flex flex-col gap-2">
      {candidates !== null && candidates.length > 0 && (
        <Select
          className="w-full font-mono"
          value={manual.trim() ? "" : selected}
          onChange={(e) => {
            setSelected(e.target.value);
            setManual("");
          }}
          aria-label={t("engines.detectedAria", { name: instance.displayName })}
          disabled={busy}
        >
          <option value="">{t("engines.selectBinary")}</option>
          {candidates.map((p) => (
            <option key={p} value={p}>{p}</option>
          ))}
        </Select>
      )}
      <input
        type="text"
        value={manual}
        onChange={(e) => setManual(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== "Enter") return;
          e.preventDefault();
          if (!value || !dirty) return;
          save();
        }}
        placeholder={candidates?.length ? t("engines.manualPath") : "/absolute/path/to/cli"}
        aria-label={t("engines.customAria", { name: instance.displayName })}
        spellCheck={false}
        disabled={busy}
        className="w-full rounded-lg border border-hairline/40 bg-inset px-3 py-2 font-mono text-[12px] text-ink placeholder:font-sans placeholder:text-ink-secondary focus:outline-none disabled:opacity-50"
      />
      {probe && !probe.ok && probe.message && (
        <div role="alert" className="flex gap-1.5 rounded-lg border border-warning/25 bg-warning/10 px-2.5 py-2 text-[12px] leading-relaxed text-warning">
          <TriangleAlert size={13} className="mt-0.5 shrink-0" />
          <span>{t("engines.testFailed", { message: probe.message })}</span>
        </div>
      )}
      {probe?.ok && probe.version && (
        <div className="text-[12px] text-success">{t("engines.testPassed", { version: probe.version })}</div>
      )}
      {error && <div role="alert" className="text-[12px] text-danger">{error}</div>}
      <div className="flex justify-end gap-2">
        <button
          onClick={onClose}
          disabled={busy}
          className="rounded-lg px-3 py-1.5 text-[13px] text-ink-secondary hover:bg-raised/50 hover:text-ink disabled:opacity-50"
        >
          {t("common.cancel")}
        </button>
        {probe && !probe.ok ? (
          <>
            <button
              onClick={() => setProbe(null)}
              disabled={busy}
              className="rounded-lg px-3 py-1.5 text-[13px] text-ink-secondary hover:bg-raised/50 hover:text-ink disabled:opacity-50"
            >
              {t("engines.editPath")}
            </button>
            <button
              onClick={() => persist()}
              disabled={busy}
              className="flex items-center gap-1.5 rounded-lg bg-raised px-3 py-1.5 text-[13px] text-danger hover:bg-raised-hover disabled:opacity-50"
            >
              {saving ? <Loader2 size={13} className="animate-spin" /> : t("engines.saveAnyway")}
            </button>
          </>
        ) : (
          <button
            onClick={save}
            disabled={busy || !value || !dirty}
            className={cn(
              "flex w-[72px] items-center justify-center gap-1.5 rounded-lg py-1.5 text-[13px]",
              "bg-raised text-ink hover:bg-raised-hover",
              "disabled:cursor-not-allowed disabled:opacity-50",
            )}
          >
            {busy ? <Loader2 size={13} className="animate-spin" /> : <><Check size={13} />{t("common.save")}</>}
          </button>
        )}
      </div>
    </div>
  );
}

/** The executable behind an engine: its path, Claude's self-update, and a reset to the default. */
function EngineAdvanced({ instance }: { instance: InstanceInfo }) {
  const { refreshInstances } = useStore();
  const [open, setOpen] = useState(false);
  const cliMotion = useMenuMotion(open);
  const [switching, setSwitching] = useState(false);
  const [updating, setUpdating] = useState(false);
  const [updatedVersion, setUpdatedVersion] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const wasOpenFor = useRef<string | null>(null);

  useEffect(() => {
    if (wasOpenFor.current !== null && wasOpenFor.current !== instance.cli) {
      setOpen(false);
    }
    wasOpenFor.current = instance.cli ?? null;
  }, [instance.cli]);

  const reset = () => {
    if (switching || updating) return;
    setSwitching(true);
    setError(null);
    api(`/api/instances/${encodeURIComponent(instance.instanceId)}`, {
      method: "PATCH",
      body: JSON.stringify({ cli: "" }),
    })
      .then(() => Promise.resolve(refreshInstances()).catch(() => {}))
      .catch((e) => setError(e.message))
      .finally(() => setSwitching(false));
  };

  const updateClaude = () => {
    if (switching || updating) return;
    setUpdating(true);
    setUpdatedVersion(null);
    setError(null);
    api(`/api/instances/${encodeURIComponent(instance.instanceId)}/claude-update`, {
      method: "POST",
      body: JSON.stringify({}),
    })
      .then(async ({ version }: { version: string }) => {
        setUpdatedVersion(version);
        await Promise.resolve(refreshInstances()).catch(() => {});
      })
      .catch((e) => setError(e.message))
      .finally(() => setUpdating(false));
  };

  return (
      <details className="mt-4 border-t border-hairline/40 pt-3">
        <summary className="cursor-pointer rounded-md py-1 text-[12px] font-medium text-ink-secondary outline-none hover:text-ink focus-visible:ring-2 focus-visible:ring-accent">{t("engines.library.advanced")}</summary>
        <p className="mt-2 text-[12px] leading-relaxed text-ink-secondary">{t("engines.footer")}</p>
        <div className="mt-3 flex flex-wrap items-center gap-2 text-[13px]">
          {instance.cli ? (
            <span className="w-full break-all font-mono text-[12px] text-ink-secondary" title={instance.cli}>
              {instance.cli}
            </span>
          ) : (
            instance.cliDefault && (
              <span className="break-all font-mono text-[11px] text-ink-secondary">{instance.cliDefault}</span>
            )
          )}
          {instance.snapshot.version && (
            <span className="break-all text-[11px] text-ink-secondary" title={instance.snapshot.version}>
              {instance.snapshot.version}
            </span>
          )}
          <span className="flex-1" />
          {instance.driverKind === "claudeAgent" && (
            <button
              onClick={updateClaude}
              disabled={switching || updating}
              className="flex shrink-0 items-center gap-1 text-[12px] text-ink-secondary hover:text-ink disabled:opacity-50"
            >
              {updating ? <Loader2 size={12} className="animate-spin" /> : <RefreshCw size={12} />}
              {updating ? t("engines.updating") : t("engines.updateClaude")}
            </button>
          )}
          {instance.cli && (
            <button
              onClick={reset}
              disabled={switching || updating}
              className="shrink-0 text-[12px] text-ink-secondary hover:text-ink disabled:opacity-50"
            >
              {switching ? t("engines.resetting") : t("engines.reset")}
            </button>
          )}
          <button
            onClick={() => setOpen((v) => !v)}
            disabled={updating}
            aria-expanded={open}
            className={cn(
              "shrink-0 rounded-lg border border-hairline/40 px-3 py-1 text-[12px]",
              open ? "bg-accent/15 text-accent" : "text-ink-secondary hover:bg-raised/50 hover:text-ink",
              "disabled:opacity-50",
            )}
          >
            {t("engines.setCli")}
          </button>
        </div>
        {updatedVersion && (
          <div role="status" className="mt-1 text-[12px] text-success">{t("engines.claudeUpdated", { version: updatedVersion })}</div>
        )}
        {error && <div role="alert" className="mt-1 text-[12px] text-danger">{error}</div>}
        {cliMotion.shown && (
          <div className={cliMotion.className} {...cliMotion.exitProps}>
            <CustomPicker
              instance={instance}
              cliDefault={instance.cliDefault}
              onClose={() => setOpen(false)}
              onSaved={refreshInstances}
            />
          </div>
        )}
      </details>
  );
}

/** Drops an added Antigravity account or an added server. Signing out and hiding live in the provider menu. */
function EngineAccountAction({ instance, removeBody = "accounts.removeBodyAntigravity" }: { instance: InstanceInfo; removeBody?: LocaleKey }) {
  const { state, dispatch, refreshInstances } = useStore();
  const [confirming, setConfirming] = useState(false);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [blocked, setBlocked] = useState<ProviderUse[]>([]);
  const usedBy = state.bots.filter((bot) => bot.modelSelection.instanceId === instance.instanceId).length;
  const label = t("accounts.remove");
  const run = async () => {
    setConfirming(false);
    setRunning(true);
    setError(null);
    setBlocked([]);
    try {
      const { instances } = await api(`/api/instances/${encodeURIComponent(instance.instanceId)}`, { method: "DELETE" });
      if (Array.isArray(instances)) dispatch({ type: "instances", instances });
      else await refreshInstances();
    } catch (cause) {
      const uses = blockedUses(cause);
      if (uses.length > 0) setBlocked(uses);
      else setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setRunning(false);
    }
  };
  return <>
    <div className="flex flex-wrap items-center gap-2">
      <button type="button" disabled={running || usedBy > 0} onClick={() => setConfirming(true)} className="rounded-lg px-2.5 py-1.5 text-[12px] font-medium text-danger hover:bg-danger/10 disabled:cursor-not-allowed disabled:opacity-50">
        {running ? <Loader2 size={13} className="animate-spin" /> : label}
      </button>
      {usedBy > 0 && <p className="text-[11px] text-ink-secondary">{t("accounts.inUse", { count: String(usedBy) })}</p>}
    </div>
    {blocked.length > 0 && <ProviderBlockers name={instance.displayName} uses={blocked} onClose={() => setBlocked([])} />}
    {error && <p role="alert" className="text-[12px] text-danger">{error}</p>}
    <ConfirmDialog open={confirming} title={t("accounts.removeTitle", { name: instance.displayName })} body={t(removeBody)}
      confirmLabel={label} tone="neutral" pending={running} onCancel={() => { if (!running) setConfirming(false); }} onConfirm={() => void run()} />
  </>;
}

function AntigravityAddAccount({ source }: { source: InstanceInfo }) {
  const { state } = useStore();
  const [addedId, setAddedId] = useState<string | null>(null);
  const added = addedId ? state.instances.find((instance) => instance.instanceId === addedId && instance.snapshot.authenticated !== true) : undefined;
  return <>
    <AddAccount label={t("engineSetup.antigravity.addAccount")} endpoint="/api/instances/antigravity-accounts" extra={{ sourceInstanceId: source.instanceId }} onAdded={setAddedId} />
    {added && <div data-antigravity-added={added.instanceId}><EngineSetup instance={added} unframed /></div>}
  </>;
}

function EngineRow({ instance, bare = false }: { instance: InstanceInfo; bare?: boolean }) {
  const policyNote = instance.policy && <p className="mb-2 text-[12px] leading-relaxed text-ink-secondary">
    <span className="font-medium text-ink">{t("policy.managedBy", { organization: instance.policy.organizationName })}</span> · {instance.policy.reason}
  </p>;
  if (instance.trialCredit) return <EngineCard instance={instance} bare={bare}>
    <p data-trial-credit={instance.trialCredit} className="text-[13px] leading-relaxed text-ink-secondary">{t(instance.trialCredit === "used_up" ? "engines.trialCreditUsedUp"
      : instance.trialCredit === "ended" ? "engines.trialCreditEnded" : engineReady(instance) ? "engines.trialCredit" : "engines.trialCreditOwn")}</p>
  </EngineCard>;
  if (instance.readOnly) return <EngineCard instance={instance} bare={bare}>
    {policyNote}
    <p className="text-[13px] leading-relaxed text-ink-secondary">{t("organization.managedEngine")}</p>
    {!engineReady(instance) && <p className="mt-2 text-[12px] text-ink-secondary">{t("organization.engineUnavailable")}</p>}
  </EngineCard>;

  return (
    <EngineCard instance={instance} bare={bare}>
      {!bare && <div className="mb-2 flex justify-end"><ProviderMenu instance={instance} /></div>}
      {policyNote}
      {!engineReady(instance) && <EngineSetup instance={instance} intent={instance.access === "custom" ? "inject" : "cloud"} description={instance.codexEndpoint ? t("agentEndpoints.codexHint") : undefined} unframed />}
      {engineReady(instance) && <ApiKeyEngineManage instance={instance} className="mt-3" />}
      {engineReady(instance) && instance.serverKind === "ollama" && <OllamaModels instance={instance} className="mt-3" />}
      {/* A server added by address (LM Studio, Ollama, a gateway) is removed here too, not only from API keys. */}
      {isAddedServer(instance) && <div className="mt-3"><EngineAccountAction instance={instance} removeBody="claudeEndpoints.removeBody" /></div>}
      {/* The setup panel that first said so is gone once the engine is Ready. */}
      {engineReady(instance) && <AppCopyNotice instance={instance} className="mt-3" />}
      {instance.snapshot.update && <EngineUpdateNotice update={instance.snapshot.update} instance={instance} className="mt-3" quiet />}
      {instance.snapshot.warning && <EngineWarningNotice warning={instance.snapshot.warning} className="mt-3" />}
      {engineReady(instance) && instance.snapshot.authenticated === true && (
        instance.authentication?.method === "device-code"
          ? <p className="flex items-center gap-1.5 text-[12px] text-success"><Check size={13} />{t(DEVICE_SIGN_IN_COPY[deviceSignInProvider(instance.driverKind)].connectedAccount)}</p>
          : instance.authentication?.method === "paste-code" && (
            <p className="flex items-center gap-1.5 text-[12px] text-success"><Check size={13} />{t("engineSetup.claude.connectedAccount")}</p>
          )
      )}
      {instance.freeUpSpace && <AntigravityFreeSpace instance={instance} />}
      {instance.driverKind === "antigravityAgent" && (
        <div className="mt-3 space-y-3">
          {instance.snapshot.authenticated && <p className="break-words text-[12px] text-ink-secondary">{instance.snapshot.account?.email ?? t("engineSetup.antigravity.emailUnavailable")}</p>}
          <AntigravityAddAccount source={instance} />
          {instance.instanceId.startsWith("antigravity-") && <EngineAccountAction instance={instance} />}
        </div>
      )}
      <EngineAdvanced instance={instance} />
    </EngineCard>
  );
}

/** "Ready", "Not set up", "Needs attention": the status first, with its 6 px dot. */
function simpleStatus(instance: InstanceInfo, ready: boolean, accounts: InstanceInfo[]): { tone: "success" | "warning" | null; text: string } {
  if (ready) {
    if (accounts.length > 1) return { tone: "success", text: t("settings.ai.accounts", { count: accounts.length }) };
    const email = instance.snapshot.authenticated === true ? instance.snapshot.account?.email : undefined;
    const model = instance.models?.options.find((option) => option.id === instance.models.default)?.label;
    return { tone: "success", text: [email ?? t("settings.ai.ready"), model].filter(Boolean).join(" · ") };
  }
  if (instance.snapshot.ollama) return { tone: null, text: ollamaShortStatus(instance.snapshot.ollama) };
  if (instance.snapshot.state === "available" && instance.snapshot.authenticated === false) return { tone: "warning", text: t("settings.ai.attention") };
  // What it still needs, in a few plain words: an account sign-in or a key.
  const needs = instance.authentication !== undefined ? t("settings.ai.needsAccountOrKey") : t("settings.ai.needsKey");
  return { tone: null, text: `${t("settings.ai.notSetUp")} · ${needs}` };
}

function ProviderRow({ instance, accounts, title, ready, open, onToggle, compact, children, inSettings }: {
  instance: InstanceInfo; accounts: InstanceInfo[]; title: string; ready: boolean; open: boolean;
  onToggle: () => void; compact: boolean; children: ReactNode; inSettings: boolean;
}) {
  const status = simpleStatus(instance, ready, accounts);
  const action = t(open ? "common.close" : ready ? "settings.simple.ai.manage" : "settings.simple.ai.setUp");
  return <>
    <div data-simple-engine={instance.instanceId} className={cn("relative flex items-center gap-2 px-4 hover:bg-menu-hover @min-[420px]/rows:gap-3", compact && !ready && !status.tone ? "min-h-11 py-1.5" : "min-h-16 py-3")}>
      <span className="flex size-8 shrink-0 items-center justify-center" aria-hidden="true">{inSettings ? <SettingsProviderMark instance={instance} size={24} /> : <InstanceProviderMark instance={instance} size={24} />}</span>
      <span className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="truncate text-[14px] font-medium leading-5 text-ink">{title}</span>
        {!(compact && !ready && !status.tone) && <span title={status.text} className="truncate text-[13px] leading-[18px] text-ink-secondary"><StatusDot tone={status.tone} />{status.text}</span>}
      </span>
      {inSettings && ready && accounts.length === 1 && <ProviderUsage instance={instance} />}
      <button type="button" aria-label={`${action} · ${title}`} aria-expanded={open}
        className="ui-button ui-button-md shrink-0 rounded-full after:absolute after:inset-0" onClick={onToggle}>
        {action}
      </button>
      {(accountGroupOf(instance) === null || (accountGroupOf(instance) === "command-code" && accounts.every((account) => account.snapshot.state !== "available"))) && <div className="relative"><ProviderMenu instance={instance} /></div>}
    </div>
    {open && <div data-provider-fold={instance.instanceId} className="px-4 pb-4 pt-3 @min-[480px]/rows:ps-[60px]">{children}</div>}
  </>;
}

function SimpleEngines({ rows, titleOf, accountsOf, isReady, renderEngine, more, accountsOnly = false }: {
  rows: InstanceInfo[];
  titleOf: (instance: InstanceInfo) => string;
  accountsOf: (instance: InstanceInfo) => InstanceInfo[];
  isReady: (instance: InstanceInfo) => boolean;
  renderEngine: (instance: InstanceInfo, bare?: boolean) => ReactNode;
  more: { id: string; open: boolean; onToggle: () => void };
  /** The chat's sign-in card: every account row in view, no fold and no hidden providers. */
  accountsOnly?: boolean;
}) {
  const [opened, setOpened] = useState<string | null>(null);
  const [addingGlm, setAddingGlm] = useState(false);
  const canAddGlm = !accountsOnly && rows.some((instance) => accountGroupOf(instance) === "claude" && !instance.managed && !instance.policy)
    && !rows.some((instance) => instance.claudeEndpoint?.preset === "zai-coding-plan");
  // A hidden provider is gone from the instance list, so without these rows nothing in Settings brings it back.
  const allHidden = useHiddenProviders(), hidden = accountsOnly ? [] : allHidden;
  const featured = rows.filter((instance) => accountsOnly || isReady(instance) || accountsOf(instance).some((account) => account.authentication !== undefined));
  const others = rows.filter((instance) => !featured.includes(instance));
  const candidates = accountsOnly ? [] : rows.filter((instance) => !instance.readOnly && !isReady(instance));
  const list = useRef<HTMLDivElement>(null);
  const pick = (instance: InstanceInfo) => {
    if (others.includes(instance) && !more.open) more.onToggle();
    setOpened(instance.instanceId);
    window.requestAnimationFrame(() => {
      const target = Array.from(list.current?.querySelectorAll<HTMLElement>("[data-simple-engine]") ?? [])
        .find((row) => row.dataset.simpleEngine === instance.instanceId);
      target?.querySelector("button")?.focus({ preventScroll: true });
      target?.scrollIntoView?.({ block: "nearest" });
    });
  };
  const row = (instance: InstanceInfo, compact: boolean) => {
    const open = opened === instance.instanceId;
    return <ProviderRow key={instance.instanceId} instance={instance} accounts={accountsOf(instance)} inSettings={!accountsOnly} title={titleOf(instance)} ready={isReady(instance)} open={open} compact={compact}
      onToggle={() => setOpened(open ? null : instance.instanceId)}>{renderEngine(instance, true)}</ProviderRow>;
  };
  return (
    <div ref={list} className="@container/providers">
      <SettingsGroup label={t("settings.ai.providers")} actions={<>
        {!accountsOnly && <span className="hidden text-[12px] text-ink-secondary @min-[540px]/providers:block">{t("settings.glance.aiReady", { count: rows.filter(isReady).length })}</span>}
        <RefreshEngines />
        {(candidates.length > 0 || canAddGlm) && <AddProvider providers={candidates} titleOf={titleOf} onPick={pick}
          onAddGlm={canAddGlm ? () => setAddingGlm(true) : undefined} />}
      </>}>
        <ProviderOffStatus className="mx-4 mb-2" />
        {addingGlm && <GlmCodingPlanDialog onClose={() => setAddingGlm(false)} />}
        <SettingsRows icons>
          {featured.map((instance) => row(instance, false))}
          {others.length + hidden.length > 0 && (
            <SettingsFoldRow id={more.id} title={t("settings.ai.moreProviders")} value={String(others.length + hidden.length)} open={more.open} onToggle={more.onToggle}
              leading={<span aria-hidden="true" />}>
              {others.map((instance) => row(instance, true))}
              <HiddenProviderRows hidden={hidden} />
            </SettingsFoldRow>
          )}
        </SettingsRows>
      </SettingsGroup>
    </div>
  );
}

/** The chat's AI sign-in card: Simple Providers with only the accounts a person signs in to (Claude, ChatGPT or Codex,
 * Antigravity), for an owner or admin. */
export function AiSignInSettings() {
  const { state } = useStore();
  if (state.config?.macAppStore) return <AdminOnly><MacAppStoreProviders /></AdminOnly>;
  const { groups, groupOf, titleOf, rows, accountsOf, isReady } = groupedAccounts(state.instances.filter((instance) => ["claude", "chatgpt"].includes(accountGroupOf(instance) ?? "") || (instance.driverKind === "antigravityAgent" && !instance.readOnly)));
  const renderEngine = (instance: InstanceInfo, bare = false) => {
    const group = groupOf(instance);
    return group ? <AccountsCard group={group} accounts={groups.get(group)!} bare={bare} /> : <EngineRow instance={instance} bare={bare} />;
  };
  return <AdminOnly><div data-ai-sign-in="">
    <SimpleEngines rows={rows} titleOf={titleOf} accountsOf={accountsOf} isReady={isReady} renderEngine={renderEngine} accountsOnly more={{ id: "ai-sign-in-more", open: false, onToggle: () => {} }} />
  </div></AdminOnly>;
}

export function EnginesSettings({ simple = false, more }: { simple?: boolean; more?: { id: string; open: boolean; onToggle: () => void } }) {
  const { state } = useStore();
  // Leaving Settings ends the "now uses the copy Seira installed" lines.
  useEffect(() => forgetAppCopySwitches, []);
  const listed = listedProviders(state.instances);
  const { groups, groupOf, titleOf, rows, accountsOf, isReady } = groupedAccounts(listed);
  // A hidden ordinary Claude instance takes its card, and the endpoint section inside it, away. A hosted
  // workspace lists every engine read-only and refuses instance changes, so there the section has no Add.
  const hostedWorkspace = rows.length > 0 && rows.every((instance) => instance.readOnly);
  const orphanCodexEndpoints = !groups.has("chatgpt") && !hostedWorkspace;
  const orphanEndpoints = !groups.has("claude") && !hostedWorkspace;
  const renderEngine = (instance: InstanceInfo, bare = false) => {
    const group = groupOf(instance);
    return group
      ? <AccountsCard group={group} accounts={groups.get(group)!} bare={bare}
        advanced={<>{group === "claude" ? <><ClaudeEndpoints /><ClaudeBedrockEndpoints /></> : group === "chatgpt" && <CodexEndpoints />}<EngineAdvanced instance={instance} /></>} />
      : <EngineRow instance={instance} bare={bare} />;
  };

  if (simple && more) return <>
    <SimpleEngines rows={rows} titleOf={titleOf} accountsOf={accountsOf} isReady={isReady} renderEngine={renderEngine} more={more} />
    {orphanEndpoints && <div className="px-4"><ClaudeEndpoints /><ClaudeBedrockEndpoints /></div>}
    {orphanCodexEndpoints && <div className="px-4"><CodexEndpoints /></div>}
  </>;

  return (
    <div className="flex min-w-0 flex-col gap-6 pb-2">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 flex-1 basis-60 space-y-2 px-4">
          <h1 className="text-[22px] font-semibold tracking-tight text-ink">{t("settings.engines.title")}</h1>
          <p className="mt-2 max-w-lg text-[13px] leading-relaxed text-ink-secondary">{t("engines.library.intro")}</p>
        </div>
        <RefreshEngines />
      </div>
      <EngineSections instances={rows} isReady={isReady} renderEngine={renderEngine} />
      {orphanEndpoints && <div className="px-4"><ClaudeEndpoints /><ClaudeBedrockEndpoints /></div>}
      {orphanCodexEndpoints && <div className="px-4"><CodexEndpoints /></div>}
      <ProviderOffStatus className="mx-4" />
      <HiddenEngines />
      <CacheKeepWarmSettings />
    </div>
  );
}
