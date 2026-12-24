import { useEffect, useState } from "react";
import { Bot, KeyRound, Layers, Puzzle, Smartphone, Sparkles, X } from "lucide-react";
import { t } from "@/lib/i18n";
import { MODE_LABEL_KEY } from "@/lib/ai-pool";
import { productName } from "@/lib/brand";
import { skillsLibraryEnabled } from "@/lib/feature-flags";
import { useStore } from "@/state/store";
import { useTeamPeople } from "@/state/team-people";
import { AdminOnly } from "../../AdminOnly";
import { useProvidersRefused } from "@/lib/use-providers-refused";
import { AccountRotationSettings } from "../../AccountRotationSettings";
import { HelperModelsSettings } from "../../HelperModelsSettings";
import { LimitReachedSettings } from "../../LimitReachedSettings";
import { AutomaticRecoverySettings } from "../../AutomaticRecoverySettings";
import { AiPoolSettings } from "../../AiPoolSettings";
import { AwayEmailsSetting } from "../../AwayEmailsSetting";
import { PausedBotsButton } from "../../AwakeBotsPicker";
import { BrowserProxyRow, BuiltInBrowserRow, NewBrowserSettings, SearchEngineRow, ServerSitesRow } from "../../BrowserSettingsRows";
import { CacheKeepWarmSettings } from "../../CacheKeepWarmSettings";
import { TeamPeopleCard } from "../../CloudAccountSettings";
import { CloudKeepHere } from "../../CloudKeepHere";
import { CustomDomainSettings } from "../../CustomDomainSettings";
import { preloadConnectedApps } from "@/lib/connected-apps";
import { DecisionModelSettings } from "../../DecisionModelSettings";
import { EstatesSettings } from "../../EstateTargetSettings";
import { OwnerHandoffSettings } from "../../OwnerHandoffSettings";
import { DisplayNameSetting } from "../../DisplayNameSetting";
import { RunReviewSection } from "../RunReviewSection";
import { YourRhythmSection } from "../YourRhythmSection";
import { PasskeysSetting } from "../../PasskeysSetting";
import { DefaultBotSidebarRow } from "../../DefaultBotControls";
import { EnginesSettings } from "../../EnginesSettings";
import { ImageGenerationSettings } from "../../ImageGenerationSettings";
import { LocalComputerSection } from "../../LocalComputerSection";
import { BotMemorySettings } from "../../BotMemorySettings";
import { McpCallTimeoutSettings } from "../../McpCallTimeoutSettings";
import { DefaultBotSettings } from "../../NewBotDialog";
import { PlaceLookRows } from "../../PlaceLookCard";
import { ProfileFields } from "../../ProfileSettings";
import { RoomTurnTimeoutSettings } from "../../RoomTurnTimeoutSettings";
import { SavedStepsRow } from "../../SavedStepsRow";
import { TeamSettingsDialog } from "../../TeamSettingsDialog";
import { Card, SettingRow, SettingsDisclosureRow, SettingsFoldRow, SettingsGroup, SettingsLinkRow, SettingsRows } from "../../SettingsPrimitives";
import { KEY_SECTIONS, type KeySectionId } from "../../keys/key-catalog";
import { DesktopKinds } from "../DesktopKinds";
import { SkillsSection } from "../../SkillsSection";
import { ThreadConcurrencySettings } from "../../ThreadConcurrencySettings";
import { usePhonePlaceState } from "../phone-status";
import { KeysPage } from "../../keys/KeysPage";
import { MacAppStoreProviders } from "../../keys/MacAppStoreProviders";
import { BrowserProfilesRow, ExperimentalFeaturesRow, NewBotEffortRow } from "../../AppSettingsRows";
import { SettingsProviderMark } from "../SettingsProviderMark";
import { pageById } from "../settings-index";
import { SettingsPlaceSummary } from "./SettingsPlaceSummary";
import { readyProviders } from "./settings-providers";
import { useSettingsShell } from "../settings-shell";
import { AdvancedSection } from "../AdvancedSection";

const GROUPED_NOTE = "seira-settings-grouped-note";
const GROUPED_DAYS = 30;

/** Shown for 30 days to a device that used Settings before it was grouped; never on a new install. */
function useGroupedNote(): [boolean, () => void] {
  const [shown, setShown] = useState(false);
  useEffect(() => {
    try {
      const raw = localStorage.getItem(GROUPED_NOTE);
      if (raw === "dismissed") return;
      const first = raw ? Number(raw) : null;
      if (first === null) {
        const before = ["seira-skin", "seira-advanced-mode", "seira-send-key"].some((key) => localStorage.getItem(key) !== null);
        if (!before) { localStorage.setItem(GROUPED_NOTE, "dismissed"); return; }
        localStorage.setItem(GROUPED_NOTE, String(Date.now()));
        setShown(true);
        return;
      }
      setShown(Date.now() - first < GROUPED_DAYS * 86_400_000);
    } catch { /* storage may be blocked */ }
  }, []);
  return [shown, () => { setShown(false); try { localStorage.setItem(GROUPED_NOTE, "dismissed"); } catch { /* storage may be blocked */ } }];
}

export function OverviewPage() {
  const { ctx, place, go, anchor } = useSettingsShell();
  const { state, dispatch } = useStore();
  const [note, dismiss] = useGroupedNote();
  const phone = usePhonePlaceState(!ctx.client);
  const team = state.config?.team;
  const teamOwner = useTeamPeople()?.me?.role === "owner";
  const phoneValue = phone.kind === "paired" || phone.kind === "attention" ? t("settings.glance.phonePaired", { count: phone.count })
    : phone.kind === "none" ? t("settings.glance.notSetUp") : undefined;
  const providers = ctx.admin ? readyProviders(state.instances) : [];
  const apps = useConnectedAppCount(ctx.advanced);
  return <>
    <SettingsPlaceSummary connected={state.connected !== false} />
    {note && (
      <SettingsRows>
        <div className="flex min-h-11 items-center gap-6 py-2 pl-4 pr-2" data-settings-grouped-note="">
          <p className="min-w-0 flex-1 text-[14px] leading-5 text-ink">{t(ctx.desktop ? "settings.overview.grouped" : "settings.overview.groupedBrowser", { place: place.name })}</p>
          <button type="button" aria-label={t("settings.dismiss")} onClick={dismiss} className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-ink-secondary hover:bg-menu-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-focus"><X size={14} aria-hidden="true" /></button>
        </div>
      </SettingsRows>
    )}
    <SettingsGroup label={t("settings.overview.connections")} block="glance">
      <SettingsRows icons>
        {pageById("phone").when(ctx) && <SettingsLinkRow title={t("settings.section.phoneDevices")} value={phoneValue}
          leading={<Smartphone size={16} aria-hidden="true" />} onClick={() => go("phone")} data={{ "data-glance": "phone" }} />}
        {pageById("ai").when(ctx) && <SettingsLinkRow title={t("keys.section.ai")} leading={<Sparkles size={16} aria-hidden="true" />}
          onClick={() => go("ai", "providers")} data={{ "data-glance": "ai" }}
          badge={providers.length > 0 && <span aria-hidden="true" className="me-2 hidden items-center gap-2 @min-[460px]/rows:flex">
            {providers.slice(0, 5).map((instance) => <SettingsProviderMark key={instance.instanceId} instance={instance} size={16} />)}
          </span>}
          value={ctx.admin ? providers.length ? t("settings.glance.aiReady", { count: providers.length }) : t("settings.glance.aiStart") : t("settings.glance.aiAdmin")} />}
        {ctx.advanced && <SettingsLinkRow title={t("settings.glance.apps")} leading={<Puzzle size={16} aria-hidden="true" />} external
          value={apps === null ? undefined : apps > 0 ? t("settings.glance.appsConnected", { count: apps }) : t("settings.glance.appsNone")}
          onClick={() => { dispatch({ type: "toggleAppSettings", open: false }); dispatch({ type: "togglePlugins", open: true }); }} data={{ "data-glance": "apps" }} />}
      </SettingsRows>
    </SettingsGroup>
    <SettingsGroup label={t("settings.overview.sidebarTitle")} block="sidebar">
      <SettingsRows icons><PlaceLookRows /><DefaultBotSidebarRow simple /></SettingsRows>
    </SettingsGroup>
    {ctx.desktop && ctx.cloud && team && team.cloudPage && <div data-settings-block="people-and-plan"><TeamPeopleCard team={team} admin={ctx.admin} owner={teamOwner} /></div>}
    {place.kind === "server" && ctx.admin && !ctx.client && (ctx.advanced || anchor === "address") && <CustomDomainSettings />}
    {place.kind === "server" && ctx.admin && !ctx.client && (ctx.advanced || anchor === "dashboard") && <OwnerHandoffSettings sought={anchor === "dashboard"} />}
    {place.kind === "server" && ctx.admin && !ctx.client && (ctx.advanced || anchor === "estates") && <EstatesSettings />}
  </>;
}

function useConnectedAppCount(enabled: boolean): number | null {
  const [count, setCount] = useState<number | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let alive = true;
    void preloadConnectedApps().then((inventory) => { if (alive) setCount(Object.values(inventory.services).filter((status) => status.connected).length); }).catch(() => {});
    return () => { alive = false; };
  }, [enabled]);
  return count;
}

function ModelSettings() {
  const { anchor, go } = useSettingsShell();
  const { state } = useStore();
  const [open, setOpen] = useState(false);
  const [showPool, setShowPool] = useState(false);
  const expanded = showPool || anchor === "ai-pool";
  const togglePool = () => {
    if (anchor === "ai-pool") go("ai");
    setShowPool(!expanded);
  };
  const pool = state.config?.aiPool;
  return (
    <SettingsGroup label={t("settings.ai.models")}>
      <SettingsRows icons>
        <div className="contents" data-settings-block="all-bots-model">
          <SettingsLinkRow title={t("settings.ai.allBotsModel")} subtitle={t("settings.ai.allBotsModelLine")}
            leading={<Bot size={16} aria-hidden="true" />} onClick={() => setOpen(true)} data={{ "data-all-bots-model": "" }} />
        </div>
        <div className="contents" data-settings-block="ai-pool">
          <SettingsFoldRow id="ai-pool" title={t("settings.ai.pool")} subtitle={t("settings.pool.title")} open={expanded}
            leading={<Layers size={16} aria-hidden="true" />} onToggle={togglePool}
            value={pool?.enabled ? <span className="hidden @min-[420px]/rows:inline">{t(MODE_LABEL_KEY[pool.mode])}</span> : undefined} />
        </div>
      </SettingsRows>
      {expanded && <AiPoolSettings />}
      {open && <TeamSettingsDialog scope={{ all: true }} onClose={() => setOpen(false)} />}
    </SettingsGroup>
  );
}

export function AiPage() {
  const { ctx, anchor, go } = useSettingsShell();
  const [more, setMore] = useState(false);
  const [services, setServices] = useState(false);
  const shown = ctx.advanced || services || anchor === "ai-keys";
  const toggleServices = () => {
    if (anchor === "ai-keys") go("ai");
    setServices(!shown);
  };
  const count = KEY_SECTIONS.filter((section) => section.id !== "ai").length;
  // Advanced shows Routing and Images further down this page, so only Simple lists them under Other services, as links there.
  const exclude: KeySectionId[] = [...(anchor === "ai-keys" ? [] : ["ai" as const]), ...(ctx.advanced ? ["routing" as const, "images" as const] : [])];
  const providersRefused = useProvidersRefused();
  if (ctx.macAppStore && !providersRefused) return <AdminOnly>
    <SettingsGroup label={t("settings.ai.providers")} block="providers"><MacAppStoreProviders /></SettingsGroup>
    <ModelSettings />
    <LimitReachedSettings />
  </AdminOnly>;
  return <>
    <div role="status" className="empty:sr-only">{providersRefused && <p data-admin-only className="text-[13px] text-ink-secondary">{t("settings.ai.providersAdminOnly")}</p>}</div>
    {!providersRefused && <AdminOnly>
      <div data-settings-block="providers" className="flex scroll-mt-4 flex-col gap-6">
        <EnginesSettings simple more={{ id: "ai-more", open: more, onToggle: () => setMore((open) => !open) }} />
      </div>
      <ModelSettings />
      <LimitReachedSettings />
      {!ctx.advanced && (
        <SettingsGroup block="ai-keys-fold" label={t("settings.ai.services")}>
          <SettingsRows icons>
            <SettingsFoldRow id="ai-other-services" title={t("settings.ai.otherServices")} subtitle={t("settings.ai.keysLine")}
              leading={<KeyRound size={16} aria-hidden="true" />} value={String(count)} open={shown} onToggle={toggleServices} />
          </SettingsRows>
        </SettingsGroup>
      )}
      {shown && (
        <SettingsGroup label={ctx.advanced ? t("settings.ai.otherServices") : undefined} block="ai-keys">
          <KeysPage bare exclude={exclude} />
        </SettingsGroup>
      )}
      <AdvancedSection anchor="backup-model"><SettingsGroup label={t("settings.ai.backupModel")} block="backup-model"><AutomaticRecoverySettings /></SettingsGroup></AdvancedSection>
      <AdvancedSection anchor="account-rotation"><SettingsGroup block="account-rotation"><AccountRotationSettings /></SettingsGroup></AdvancedSection>
      <AdvancedSection anchor="routing"><DecisionModelSettings /></AdvancedSection>
      <AdvancedSection anchor="images"><ImageGenerationSettings /></AdvancedSection>
    </AdminOnly>}
  </>;
}

export function BotsPage() {
  const { ctx } = useSettingsShell();
  const { state } = useStore();
  const paused = (state.config?.pausedBots?.length ?? 0) > 0;
  return <>
    {paused && <SettingsGroup block="awake"><SettingsRows><SettingRow title={t("settings.bots.awakeTitle")} subtitle={t("settings.bots.awakeLine")}><PausedBotsButton /></SettingRow></SettingsRows></SettingsGroup>}
    <SettingsGroup label={t("settings.bots.aboutYou")} block="about-you"
      footnote={ctx.here || !ctx.desktop ? t("settings.bots.aboutYouHome", { app: productName() }) : undefined}>
      <div className="flex flex-col gap-2">
        <Card><ProfileFields /></Card>
        <SettingsRows><DisplayNameSetting /><PasskeysSetting /><AwayEmailsSetting row /></SettingsRows>
      </div>
    </SettingsGroup>
    <YourRhythmSection />
    <AdvancedSection anchor="run-review"><RunReviewSection /></AdvancedSection>
    <SettingsGroup label={t("settings.bots.newBots")} block="new-bots">
      <SettingsRows><NewBotEffortRow /><DefaultBotSettings simple /></SettingsRows>
    </SettingsGroup>
    <HelperModelsSettings />
    {!(ctx.team && !ctx.admin) && <AdvancedSection anchor="limits" also={["parallel", "group-turns", "tool-time", "bot-memory", "keep-warm"]}><SettingsGroup label={t("settings.simple.more.limits")} block="limits">
      <SettingsRows selectWidth={160}>
        <div data-settings-block="group-turns" className="contents"><RoomTurnTimeoutSettings /></div>
        {!ctx.macAppStore && <div data-settings-block="tool-time" className="contents"><McpCallTimeoutSettings /></div>}
        <div data-settings-block="bot-memory" className="contents"><BotMemorySettings /></div>
        <ThreadConcurrencySettings />
        <div data-settings-block="keep-warm" className="contents"><CacheKeepWarmSettings /></div>
      </SettingsRows>
    </SettingsGroup></AdvancedSection>}
    {skillsLibraryEnabled(state.config) && <div data-settings-block="skills"><SkillsSection /></div>}
    <AdvancedSection anchor="early"><div data-settings-block="early"><ExperimentalFeaturesRow /></div></AdvancedSection>
  </>;
}

export function DesktopsPage() {
  const { ctx, anchor } = useSettingsShell();
  const [details, setDetails] = useState(anchor === "desktop-details");
  return <>
    <SettingsGroup label={t("settings.desktops.browserSection")} block="browser">
      <SettingsRows><BuiltInBrowserRow /><SearchEngineRow /><ServerSitesRow /><BrowserProxyRow />{ctx.advanced && <div data-settings-block="new-browser" className="contents"><NewBrowserSettings /></div>}</SettingsRows>
    </SettingsGroup>
    <AdminOnly><DesktopKinds /></AdminOnly>
    <BrowserProfilesRow />
    {ctx.advanced && (
      <AdminOnly>
        <SettingsDisclosureRow id="desktop-details" block="desktop-details" title={t("settings.desktops.detailsTitle")} subtitle={t("settings.desktops.detailsLine")}
          open={details} onToggle={() => setDetails((open) => !open)}>
          <div className="flex flex-col gap-6 px-4 py-4"><LocalComputerSection /></div>
        </SettingsDisclosureRow>
      </AdminOnly>
    )}
    <AdvancedSection anchor="automation"><SettingsGroup label={t("settings.desktops.automation")} block="automation"><SettingsRows><SavedStepsRow /></SettingsRows></SettingsGroup></AdvancedSection>
  </>;
}

export function MoveSection() {
  const { ctx } = useSettingsShell();
  if (!ctx.here || !window.ogb?.cloudSendPage) return null;
  return <CloudKeepHere bridge={window.ogb.cloudSendPage} />;
}
