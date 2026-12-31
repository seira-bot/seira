import { Keyboard, Puzzle, Settings, Zap, type LucideIcon } from "lucide-react";
import { UI_PLACES, type UiPlace } from "../../shared/ui-places";
import { PALETTE_PLACE_ICONS, TEAM_MAP_ID } from "@/lib/palette-place-icons";
import { canSearchSettingsPage, pageById, SETTINGS_INDEX, visiblePages, type SettingsContext, type SettingsIndexEntry, type SettingsPageId } from "@/components/settings/settings-index";
import { productName } from "@/lib/brand";
import { t } from "@/lib/i18n";
import { isMacPlatform } from "@/lib/keyboard-shortcuts";
import type { PaletteCandidate } from "@/lib/palette-rank";
import { openActions, placeMode, placeSteps, settingsOpenAction } from "@/lib/ui-place-open";
import type { LocaleKey } from "@/locales";
import { openInbox } from "@/state/inbox";
import type { Action } from "@/state/store";

export type PaletteChat = { kind: "bot"; threads: number; teamSide: boolean } | { kind: "group"; dm: boolean };

/** What this client shows right now. Each `only` string of the UI map is a condition on these. */
export interface PaletteFacts {
  phone: boolean;
  remoteClient: boolean;
  canAddBots: boolean;
  canChangeTeamSettings: boolean;
  canPublishPages: boolean;
  inbox: boolean;
  sharedFiles: boolean;
  teamPeople: number;
  teamInvite: boolean;
  workflows: boolean;
  learn: boolean;
  threadsInSidebar: boolean;
  chat: PaletteChat | null;
  /** the open chat has a bot at work */
  working: boolean;
  settings: SettingsContext;
  placeName: string;
}

/** One predicate for each distinct `only` string of `UI_PLACES`, with the condition the screen uses to show that control. */
export const ONLY_PREDICATES: Readonly<Record<string, (facts: PaletteFacts) => boolean>> = {
  "not on a phone": (facts) => !facts.phone,
  "not on a phone, where it is under More": (facts) => !facts.phone,
  "where the person may add bots": (facts) => facts.canAddBots,
  "a desktop or web window where the person may change team settings": (facts) => !facts.remoteClient && facts.canChangeTeamSettings,
  "where the person may put pages online": (facts) => facts.canPublishPages,
  "where the app has an inbox": (facts) => facts.inbox,
  "where shared files are on": (facts) => facts.sharedFiles,
  "a team or shared server with at least two people": (facts) => facts.teamPeople >= 2 || facts.teamInvite,
  "admins of a Team Cloud": (facts) => facts.teamInvite,
  "not in a team's chat and not where the sidebar already lists threads": (facts) => facts.chat?.kind === "bot" && !facts.chat.teamSide && !facts.threadsInSidebar,
  "a bot with two or more threads": (facts) => facts.chat?.kind === "bot" && facts.chat.threads >= 2,
  "not in a one-on-one chat with a person": (facts) => !(facts.chat?.kind === "group" && facts.chat.dm),
  "where the message box offers /learn": (facts) => facts.learn,
  "a bot with a voice or Live call set up": (facts) => facts.chat?.kind === "bot",
  "while a bot works in the open chat": (facts) => facts.working,
  "a chat with one bot": (facts) => facts.chat?.kind === "bot",
  "a chat with one bot, while it works": (facts) => facts.working && facts.chat?.kind === "bot",
  "where workflows are available": (facts) => facts.workflows,
};

type PageAction = { action: Action } | { inbox: true };

const PAGE_ACTIONS: Readonly<Record<string, PageAction>> = {
  "sidebar.inbox": { inbox: true },
  "sidebar.board": { action: { type: "showBoard" } },
  "sidebar.automations": { action: { type: "showRoutines", view: "list" } },
  "sidebar.files": { action: { type: "showFiles" } },
  "sidebar.published-apps": { action: { type: "showPublishedApps" } },
  "sidebar.apps": { action: { type: "togglePlugins", open: true } },
  "sidebar.bug-reports": { action: { type: "showBugReports" } },
  "sidebar.settings": { action: { type: "toggleAppSettings", open: true } },
  "page.team-map": { action: { type: "showTeamMap" } },
};

/** Places that are the same destination as a page: one row serves both. */
const PAGE_OF_PLACE: Readonly<Record<string, string>> = {
  "board.page": "sidebar.board",
  "automations.page": "sidebar.automations",
  "files.page": "sidebar.files",
  "apps.panel": "sidebar.apps",
};

const PAGE_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ["automations.", "sidebar.automations"],
  ["workflow.", "sidebar.automations"],
  ["board.", "sidebar.board"],
  ["files.", "sidebar.files"],
  ["apps.", "sidebar.apps"],
];

const PARENT_PREFIXES: ReadonlyArray<readonly [string, string]> = [["workflow.", "automations.workflows"], ...PAGE_PREFIXES];

function placeShown(place: UiPlace, facts: PaletteFacts): boolean {
  if (place.only) {
    const visible = ONLY_PREDICATES[place.only];
    if (!visible || !visible(facts)) return false;
  }
  const parentId = PARENT_PREFIXES.find(([prefix]) => place.id.startsWith(prefix))?.[1];
  const parent = parentId ? UI_PLACES.find((one) => one.id === parentId) : undefined;
  return parent ? placeShown(parent, facts) : true;
}

const PAGE_OF_SETTING: Readonly<Record<string, string>> = { apps: "sidebar.apps" };

const TEAM_MAP = { id: TEAM_MAP_ID, labelKey: "sidebar.nav.teamMap", words: ["team", "people", "org chart", "departments", "who reports to"] } as const;

export type GoToTarget =
  | { type: "page"; id: string }
  | { type: "place"; place: UiPlace }
  | { type: "setting"; id: string; page: SettingsPageId; anchor?: string; jump?: SettingsIndexEntry["jump"]; advanced: boolean };

export interface GoToItem extends PaletteCandidate {
  target: GoToTarget;
  icon: LucideIcon;
  /** "Settings → Appearance → Theme" for a setting; absent for a page or a place. */
  path?: string;
}

export const goToIdOfPlace = (placeId: string): string => `place:${PAGE_OF_PLACE[placeId] ?? placeId}`;
export const goToIdOfSetting = (entryId: string): string => (PAGE_OF_SETTING[entryId] ? `place:${PAGE_OF_SETTING[entryId]}` : `setting:${entryId}`);

const placeName = (place: UiPlace) => (place.labelKey ? t(place.labelKey as LocaleKey) : place.label);

const union = (a: readonly string[] | undefined, b: readonly string[] | undefined): string[] => [...new Set([...(a ?? []), ...(b ?? [])])];

function settingsPageName(page: SettingsPageId, facts: PaletteFacts): string {
  if (page === "account") return t("settings.page.account");
  if (page === "app" && !facts.settings.desktop) return t("sidebar.menu.helpShort");
  return t(pageById(page).labelKey);
}

const entryName = (entry: Pick<SettingsIndexEntry, "labelKey" | "macLabelKey">) =>
  t(entry.macLabelKey && isMacPlatform() ? entry.macLabelKey : entry.labelKey, { app: productName(), helper: "" });

const JUMP_ICONS: Readonly<Record<NonNullable<SettingsIndexEntry["jump"]>, LucideIcon>> = {
  apps: Puzzle, automations: Zap, shortcuts: Keyboard, bot: Settings,
};

function settingsItems(facts: PaletteFacts): GoToItem[] {
  const ctx = facts.settings;
  const every = { ...ctx, advanced: true };
  const simpleHides = (page: SettingsPageId) => !pageById(page).when(ctx);
  const settings = t("sidebar.menu.settings");
  const items = new Map<string, GoToItem>();
  const byDestination = new Map<string, string>();
  const add = (destination: string, item: GoToItem) => {
    const same = byDestination.get(destination);
    const have = same ? items.get(same) : undefined;
    if (have) {
      have.words = union(have.words, [item.name, ...(item.words ?? [])]);
      have.top = union(have.top, item.top);
      return;
    }
    byDestination.set(destination, item.id);
    items.set(item.id, item);
  };
  for (const entry of SETTINGS_INDEX) {
    if (!canSearchSettingsPage(entry.page, ctx)) continue;
    if (!pageById(entry.page).when(every) || !(entry.when?.(every) ?? true)) continue;
    if (entry.jump === "bot" && facts.chat?.kind !== "bot") continue;
    const name = entryName(entry);
    const path = entry.jump ? undefined : [...new Set([settings, settingsPageName(entry.page, facts), name])].join(" → ");
    const into = PAGE_OF_SETTING[entry.id];
    add(into ? `place:${into}` : `${entry.page}:${entry.labelKey}:${entry.anchor ?? ""}`, {
      id: goToIdOfSetting(entry.id), name, words: entry.synonyms, top: entry.topFor, path,
      icon: entry.jump ? JUMP_ICONS[entry.jump] : pageById(entry.page).icon ?? Settings,
      target: { type: "setting", id: entry.id, page: entry.page, anchor: entry.anchor, jump: entry.jump, advanced: !ctx.advanced && (Boolean(entry.advanced) || simpleHides(entry.page)) },
    });
  }
  for (const page of visiblePages(every)) {
    if (!canSearchSettingsPage(page.id, ctx)) continue;
    const name = settingsPageName(page.id, facts);
    const own = [...items.values()].find((item) => item.target.type === "setting" && item.target.page === page.id && item.name === name);
    if (own) own.words = union(own.words, page.synonyms);
    else {
      items.set(`setting:page:${page.id}`, {
        id: `setting:page:${page.id}`, name, words: page.synonyms, path: [settings, name].join(" → "), icon: page.icon ?? Settings,
        target: { type: "setting", id: `page:${page.id}`, page: page.id, advanced: !ctx.advanced && simpleHides(page.id) },
      });
    }
  }
  return [...items.values()];
}

/** Every page, place and setting this client may show, as the rows of the Go to section. */
export function goToItems(facts: PaletteFacts): GoToItem[] {
  const items = new Map<string, GoToItem>();
  const merge = (item: GoToItem) => {
    const have = items.get(item.id);
    if (!have) items.set(item.id, item);
    else have.words = union(have.words, [item.name, ...(item.words ?? [])]);
  };
  for (const place of UI_PLACES as readonly UiPlace[]) {
    if (!placeShown(place, facts)) continue;
    const name = placeName(place);
    const own = place.labelKey && place.label !== name ? [place.label] : [];
    const words = union(place.words, own);
    if (PAGE_OF_PLACE[place.id]) {
      const page = PAGE_OF_PLACE[place.id]!;
      const target = UI_PLACES.find((one) => one.id === page);
      merge({ id: `place:${page}`, name: target ? placeName(target) : name, words: union(words, [name]), icon: PALETTE_PLACE_ICONS[page as keyof typeof PALETTE_PLACE_ICONS], target: { type: "page", id: page } });
    } else if (PAGE_ACTIONS[place.id]) merge({ id: `place:${place.id}`, name, words, icon: PALETTE_PLACE_ICONS[place.id as keyof typeof PALETTE_PLACE_ICONS], target: { type: "page", id: place.id } });
    else {
      const host = PAGE_PREFIXES.find(([prefix]) => place.id.startsWith(prefix))?.[1];
      const hostPlace = host ? UI_PLACES.find((one) => one.id === host) : undefined;
      const path = hostPlace ? `${placeName(hostPlace)} → ${name}` : undefined;
      merge({ id: `place:${place.id}`, name, words, icon: PALETTE_PLACE_ICONS[place.id as keyof typeof PALETTE_PLACE_ICONS], target: { type: "place", place }, path });
    }
  }
  if (facts.settings.advanced) merge({ id: `place:${TEAM_MAP.id}`, name: t(TEAM_MAP.labelKey), words: [...TEAM_MAP.words], icon: PALETTE_PLACE_ICONS[TEAM_MAP_ID], target: { type: "page", id: TEAM_MAP.id } });
  for (const item of settingsItems(facts)) merge(item);
  return [...items.values()];
}

export interface GoToEnv {
  dispatch: (action: Action) => void;
  advanced: boolean;
  settings: SettingsContext;
  setAdvanced: (on: boolean) => void;
}

/** What a place shows instead of opening, when this mode has no button for it. */
export interface PlaceSteps {
  name: string;
  steps: readonly string[];
}

/** Opens what the row points at the way the app does elsewhere: a page runs its page action, a place opens its page and gets the
 * spotlight of the chat's place card, a setting opens Settings on its page. A place this mode does not show comes back as its steps. */
export function activateGoTo(item: GoToItem, env: GoToEnv): PlaceSteps | null {
  const { target } = item;
  if (target.type === "page") {
    const run = PAGE_ACTIONS[target.id]!;
    if ("inbox" in run) openInbox();
    else env.dispatch(run.action);
    return null;
  }
  if (target.type === "place") {
    if (!placeMode(target.place, env.advanced).button) return { name: item.name, steps: placeSteps(target.place, env.advanced) };
    for (const action of openActions(target.place)) env.dispatch(action);
    env.dispatch({ type: "lookForPlace", id: target.place.id });
    return null;
  }
  if (target.jump === "apps") env.dispatch({ type: "togglePlugins", open: true });
  else if (target.jump === "automations") env.dispatch({ type: "showRoutines", view: "list" });
  else if (target.jump === "shortcuts") env.dispatch({ type: "toggleShortcuts", open: true });
  else if (target.jump === "bot") env.dispatch({ type: "toggleSettings", open: true });
  else {
    env.dispatch(settingsOpenAction({ id: target.id, page: target.page, ...(target.anchor ? { anchor: target.anchor } : {}) }));
  }
  return null;
}
