import { Columns2, Columns3, LayoutGrid, SlidersHorizontal, type LucideIcon } from "lucide-react";
import type { InterfaceMode } from "@/lib/interface-mode-core";
import { SIMPLE_ONLY } from "@/lib/simple-only";
import { switchView, VIEW_MODES } from "@/lib/view-switch";
import type { LocaleKey } from "@/locales";
import type { ActionState, PaletteAction } from "./palette-actions";

const VIEW_WORDS = ["view", "views", "layout", "mode", "interface", "switch view", "change view"] as const;

const OWN_WORDS: Record<InterfaceMode, { words: readonly string[]; alias: readonly string[] }> = {
  simple: { words: ["easy", "simple mode"], alias: ["simple", "simple mode", "simple view"] },
  advanced: { words: ["expert", "advanced mode"], alias: ["advanced", "advanced mode", "advanced view"] },
  panel: {
    words: ["panel mode", "panels", "panes", "columns", "three panes", "four panes", "side pane"],
    alias: ["panel", "panels", "panel mode", "panel view", "panes", "columns", "three panes", "four panes", "side pane"],
  },
};

const ICONS: Record<InterfaceMode, LucideIcon> = { simple: LayoutGrid, advanced: SlidersHorizontal, panel: Columns3 };

export const currentMode = (state: ActionState): InterfaceMode => state.previousMode ?? (state.advanced ? "advanced" : "simple");

const viewAction = (mode: InterfaceMode): PaletteAction => ({
  id: `view-${mode}`, labelKey: `palette.view.${mode}` as LocaleKey, icon: ICONS[mode], keys: null, desktopOnlyKeys: false, scope: "global", section: "views",
  words: [...VIEW_WORDS, ...OWN_WORDS[mode].words],
  aliases: [...VIEW_WORDS, ...OWN_WORDS[mode].alias],
  current: (state) => currentMode(state) === mode,
  visible: () => !SIMPLE_ONLY,
  run: () => switchView(mode),
});

/** View: Simple, View: Advanced, View: Panel and Compare views…: every view word lists them first. */
export const VIEW_ACTIONS: readonly PaletteAction[] = [
  ...VIEW_MODES.map(viewAction),
  {
    id: "compare-views", labelKey: "viewSwitch.compare", icon: Columns2, keys: null, desktopOnlyKeys: false, scope: "global", section: "views",
    words: [...VIEW_WORDS, "compare"],
    aliases: VIEW_WORDS,
    visible: () => !SIMPLE_ONLY,
    run: (dispatch) => dispatch({ type: "toggleAppSettings", open: true, section: "appearance", anchor: "view" }),
  },
];
