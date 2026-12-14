import { createContext, useContext } from "react";
import type { LiveSettingsContext, SettingsPlace } from "./settings-context";
import type { SettingsPageId } from "./settings-index";

export interface SettingsShell {
  ctx: LiveSettingsContext;
  place: SettingsPlace;
  page: SettingsPageId;
  /** the section a link, a notice or search asked for; folds holding it open */
  anchor: string | null;
  appearanceNavigation?: number;
  go: (page: SettingsPageId, anchor?: string) => void;
}

export const SettingsShellContext = createContext<SettingsShell | null>(null);

export function useSettingsShell(): SettingsShell {
  const shell = useContext(SettingsShellContext);
  if (!shell) throw new Error("useSettingsShell outside Settings");
  return shell;
}
