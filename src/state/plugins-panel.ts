import type { Action, AppState } from "./store";

export function togglePlugins(state: AppState, action: Extract<Action, { type: "togglePlugins" }>): AppState {
  const open = action.open ?? !state.pluginsOpen;
  if (open && state.config?.macAppStore) return state;
  return {
    ...state,
    pluginsOpen: open,
    pluginsSurface: action.surface ?? state.pluginsSurface,
    ...(open ? { settingsOpen: false, appSettingsOpen: false, shortcutsOpen: false } : {}),
  };
}
