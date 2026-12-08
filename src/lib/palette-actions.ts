import {
  Bot as BotIcon, CalendarClock, Keyboard, ListTodo, Palette, PanelLeft, Puzzle, Search, Server, Settings, SlidersHorizontal, Smartphone, SquarePen, UserPlus, Users, Workflow,
  type LucideIcon,
} from "lucide-react";
import { pageById, SETTINGS_INDEX } from "@/components/settings/settings-index";
import { requestChatFind } from "@/lib/chat-find";
import { t } from "@/lib/i18n";
import { setAdvancedMode } from "@/lib/interface-mode";
import { isMacPlatform, SHORTCUT_GROUPS, shortcutKeysForPlatform, type ShortcutItem } from "@/lib/keyboard-shortcuts";
import { activateGoTo, type GoToItem, type PaletteFacts } from "@/lib/palette-places";
import type { PaletteCandidate } from "@/lib/palette-rank";
import { showToast } from "@/lib/power";
import { SIMPLE_ONLY } from "@/lib/simple-only";
import { applySkinChoice, readSkinChoice, resolveSkin, SKIN_MODE, THEME_SKINS } from "@/lib/skins";
import { uiPlaceById } from "@/lib/ui-place-open";
import type { LocaleKey } from "@/locales";
import type { Action, Bot, Group } from "@/state/store";

export type ActionScope = "global" | "chat" | "thread";

export const UNDO_TTL_MS = 8000;

/** What the actions of the palette read to decide whether to show, how to be named and what to do. */
export interface ActionState {
  facts: PaletteFacts;
  advanced: boolean;
  view: "chat" | "team-map" | "routines" | "files" | "web-panel" | "published-apps" | "team-files" | "announcements" | "board";
  desktopApp: boolean;
  mac: boolean;
  dark: boolean;
  bot: Pick<Bot, "id" | "name" | "threadId" | "yourAccess"> | null;
  group: Pick<Group, "id" | "threadId"> | null;
  inviteUrl: string | null;
}

export interface PaletteAction {
  id: string;
  labelKey: LocaleKey | ((state: ActionState) => LocaleKey);
  labelParams?: (state: ActionState) => Record<string, string>;
  icon: LucideIcon;
  /** The row of `SHORTCUT_GROUPS` that holds the keys of this action. */
  keys: ShortcutItem | null;
  /** The keys are the desktop app's: the browser or the desktop menu owns them. */
  desktopOnlyKeys: boolean;
  /** The keys work on this page only. */
  keysOnView?: ActionState["view"];
  scope: ActionScope;
  /** Words that find the action after its name, and the ones that put it first. */
  words: readonly string[];
  lead?: readonly string[];
  undo?: { textKey: (state: ActionState) => LocaleKey; run: (state: ActionState) => void };
  visible: (state: ActionState) => boolean;
  run: (dispatch: (action: Action) => void, state: ActionState) => void;
}

const shortcutById = (id: string): ShortcutItem | null => SHORTCUT_GROUPS.flatMap((group) => group.items).find((item) => item.id === id) ?? null;

function goToSetting(id: string, dispatch: (action: Action) => void, state: ActionState): void {
  const entry = SETTINGS_INDEX.find((one) => one.id === id)!;
  const item: GoToItem = {
    id: `setting:${id}`, name: id,
    target: { type: "setting", id, page: entry.page, anchor: entry.anchor, jump: entry.jump, advanced: false },
  };
  activateGoTo(item, { dispatch, advanced: state.advanced, settings: state.facts.settings, setAdvanced: setAdvancedMode });
}

function goToPlace(id: string, dispatch: (action: Action) => void, state: ActionState, before: Action[] = []): void {
  const place = uiPlaceById(id)!;
  for (const action of before) dispatch(action);
  activateGoTo({ id: `place:${id}`, name: id, target: { type: "place", place } }, { dispatch, advanced: state.advanced, settings: state.facts.settings, setAdvanced: setAdvancedMode });
}

function settingShown(id: string, state: ActionState): boolean {
  const entry = SETTINGS_INDEX.find((one) => one.id === id);
  const every = { ...state.facts.settings, advanced: true };
  return Boolean(entry && pageById(entry.page).when(every) && (entry.when?.(every) ?? true));
}

const canWriteToBot = (state: ActionState) => state.bot !== null && state.bot.yourAccess !== "view";

export const PALETTE_ACTIONS: readonly PaletteAction[] = [
  {
    id: "new-bot", labelKey: "shortcuts.new-bot", icon: BotIcon, keys: shortcutById("new-bot"), desktopOnlyKeys: true, scope: "global",
    words: ["new bot", "create bot", "add bot", "agent"],
    visible: (state) => state.facts.canAddBots,
    run: (dispatch) => dispatch({ type: "newBot" }),
  },
  {
    id: "new-thread", labelKey: "palette.action.newThread", labelParams: (state) => ({ name: state.bot?.name ?? "" }), icon: SquarePen,
    keys: shortcutById("new-thread"), desktopOnlyKeys: true, scope: "chat",
    words: ["new thread", "new conversation", "new chat", "start chat"],
    visible: canWriteToBot,
    run: (dispatch, state) => dispatch({ type: "newTask", botId: state.bot!.id }),
  },
  {
    id: "new-group", labelKey: "sidebar.newChannel.title", icon: Users, keys: null, desktopOnlyKeys: false, scope: "global",
    words: ["room", "channel", "group", "team chat"],
    visible: () => true,
    run: (dispatch, state) => goToPlace("sidebar.new-group", dispatch, state),
  },
  {
    id: "new-todo", labelKey: "board.newTodo", icon: ListTodo, keys: shortcutById("board-new-todo"), desktopOnlyKeys: false, keysOnView: "board", scope: "global",
    words: ["add todo", "create todo", "task", "card"],
    visible: () => true,
    run: (dispatch, state) => goToPlace("board.new-todo", dispatch, state, [{ type: "showBoard" }]),
  },
  {
    id: "new-automation", labelKey: "palette.action.newAutomation", icon: CalendarClock, keys: null, desktopOnlyKeys: false, scope: "global",
    words: ["create automation", "add routine", "new routine", "schedule", "trigger"],
    visible: () => true,
    run: (dispatch, state) => goToPlace("automations.new", dispatch, state, [{ type: "showRoutines", view: "list" }]),
  },
  {
    id: "new-workflow", labelKey: "workflow.new", icon: Workflow, keys: null, desktopOnlyKeys: false, scope: "global",
    words: ["create workflow", "add workflow", "draw workflow", "canvas", "steps"],
    visible: (state) => state.facts.workflows,
    run: (dispatch, state) => goToPlace("automations.new", dispatch, state, [{ type: "showRoutines", view: "workflows" }]),
  },
  {
    id: "invite", labelKey: "sidebar.people.invite", icon: UserPlus, keys: null, desktopOnlyKeys: false, scope: "global",
    words: ["invite", "add person", "add member", "teammate"],
    visible: (state) => state.facts.teamInvite && state.inviteUrl !== null,
    run: (_dispatch, state) => { window.open(state.inviteUrl!, "_blank", "noopener,noreferrer"); },
  },
  {
    id: "connect-app", labelKey: "palette.action.connectApp", icon: Puzzle, keys: null, desktopOnlyKeys: false, scope: "global",
    words: ["connect", "connected apps", "integrations", "gmail", "plugins", "marketplace"],
    visible: () => true,
    run: (dispatch) => dispatch({ type: "togglePlugins", open: true }),
  },
  {
    id: "add-mcp", labelKey: "apps.mcp.add", icon: Server, keys: null, desktopOnlyKeys: false, scope: "global",
    words: ["mcp", "new mcp", "connect mcp", "custom server", "tools", "model context protocol"],
    visible: () => true,
    run: (dispatch, state) => goToPlace("apps.mcp-add", dispatch, state),
  },
  {
    id: "pair-phone", labelKey: "phone.pair.button", icon: Smartphone, keys: null, desktopOnlyKeys: false, scope: "global",
    words: ["phone", "pair", "pairing", "qr", "iphone", "android", "mobile", "companion", "connect your phone"],
    lead: ["pair phone", "pairing"],
    visible: (state) => settingShown("pair", state),
    run: (dispatch, state) => goToSetting("pair", dispatch, state),
  },
  {
    id: "find", labelKey: "shortcuts.find-conversation", icon: Search, keys: shortcutById("find-conversation"), desktopOnlyKeys: false, scope: "chat",
    words: ["search chat", "search conversation", "find in chat"],
    visible: (state) => state.view === "chat" && (state.bot !== null || state.group !== null),
    run: (_dispatch, state) => requestChatFind((state.bot ?? state.group)!.threadId),
  },
  {
    id: "shortcuts", labelKey: "shortcuts.shortcuts-cheat-sheet", icon: Keyboard, keys: shortcutById("shortcuts-cheat-sheet"), desktopOnlyKeys: false, scope: "global",
    words: ["keyboard", "keys", "hotkeys", "cheat sheet", "help"],
    visible: () => true,
    run: (dispatch) => dispatch({ type: "toggleShortcuts", open: true }),
  },
  {
    id: "open-settings", labelKey: "palette.action.openSettings", icon: Settings, keys: shortcutById("open-settings"), desktopOnlyKeys: true, scope: "global",
    words: ["settings", "preferences", "options"],
    visible: () => true,
    run: (dispatch) => dispatch({ type: "toggleAppSettings", open: true }),
  },
  {
    id: "switch-theme", labelKey: "palette.action.switchTheme", icon: Palette, keys: null, desktopOnlyKeys: false, scope: "global",
    words: ["dark", "light", "dark mode", "light mode", "night mode", "appearance", "skin", "looks"],
    lead: ["dark", "light", "dark mode", "light mode", "night mode"],
    visible: () => true,
    run: (_dispatch, state) => applySkinChoice(state.dark ? THEME_SKINS.light : THEME_SKINS.dark),
  },
  {
    id: "switch-mode", labelKey: (state) => (state.advanced ? "palette.action.switchToSimple" : "palette.action.switchToAdvanced"), icon: SlidersHorizontal,
    keys: null, desktopOnlyKeys: false, scope: "global",
    words: ["simple", "advanced", "mode", "easy", "expert"],
    lead: ["simple", "advanced", "simple mode", "advanced mode"],
    undo: { textKey: (state) => (state.advanced ? "palette.action.nowSimple" : "palette.action.nowAdvanced"), run: (state) => setAdvancedMode(state.advanced) },
    visible: () => !SIMPLE_ONLY,
    run: (_dispatch, state) => setAdvancedMode(!state.advanced),
  },
  {
    id: "toggle-sidebar", labelKey: "shortcuts.toggle-sidebar", icon: PanelLeft, keys: shortcutById("toggle-sidebar"), desktopOnlyKeys: false, scope: "global",
    words: ["sidebar", "collapse", "expand", "hide sidebar", "show sidebar", "icons"],
    visible: (state) => !state.facts.phone,
    run: (_dispatch, state) => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "\\", ctrlKey: !state.mac, metaKey: state.mac, bubbles: true, cancelable: true }));
    },
  },
];

export const labelOf = (action: PaletteAction, state: ActionState): string =>
  t(typeof action.labelKey === "function" ? action.labelKey(state) : action.labelKey, action.labelParams?.(state));

/** The keys to show on the row of an action, or null when this client shows none: a phone browser shows no key, and a key that the
 * browser keeps for itself shows in the desktop app only. */
export function actionKeys(action: PaletteAction, state: ActionState): string[] | null {
  if (!action.keys) return null;
  if (state.facts.phone && !state.desktopApp) return null;
  if (action.keysOnView && state.view !== action.keysOnView) return null;
  if (action.desktopOnlyKeys && !state.desktopApp) return null;
  return shortcutKeysForPlatform(action.keys, state.mac);
}

export interface PaletteActionItem extends PaletteCandidate {
  action: PaletteAction;
  label: string;
  keysShown: string[] | null;
}

/** The actions this client may run now, as candidates of the Actions section. */
export function paletteActionItems(state: ActionState): PaletteActionItem[] {
  return PALETTE_ACTIONS.filter((action) => action.visible(state)).map((action) => {
    const label = labelOf(action, state);
    return { id: `action:${action.id}`, name: label, words: action.words, lead: action.lead, action, label, keysShown: actionKeys(action, state) };
  });
}

/** Runs an action. An action with an undo shows a toast that puts things back. */
export function runPaletteAction(action: PaletteAction, dispatch: (action: Action) => void, state: ActionState): void {
  action.run(dispatch, state);
  const { undo } = action;
  if (undo) showToast(t(undo.textKey(state)), { ttl: UNDO_TTL_MS, actions: [{ label: t("common.undo"), quiet: true, run: () => undo.run(state) }] });
}

export function actionState(input: {
  facts: PaletteFacts;
  advanced: boolean;
  view: ActionState["view"];
  bot: ActionState["bot"];
  group: ActionState["group"];
  inviteUrl: string | null;
}): ActionState {
  return {
    ...input,
    desktopApp: input.facts.settings.desktop,
    mac: isMacPlatform(),
    dark: SKIN_MODE[resolveSkin(readSkinChoice())] === "dark",
  };
}
