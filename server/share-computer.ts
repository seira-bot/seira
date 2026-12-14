import { macAppStore } from "./mac-app-store.ts";

/** `config.json` field: the owner turned on "Share this computer" in the desktop app. */
export interface ShareComputerConfig {
  enabled: boolean;
}

export function desktopShared(desktopManaged: boolean, cfg: { shareComputer?: ShareComputerConfig }): boolean {
  return desktopManaged && !macAppStore() && cfg.shareComputer?.enabled === true;
}
