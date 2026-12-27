import type { AppConfig } from "../config.ts";

/** `features.googleApp`: the built-in Google connection. Off unless true. */
export function googleAppEnabled(cfg: Pick<AppConfig, "features">): boolean {
  return cfg.features?.googleApp === true;
}
