import { useEffect, useState } from "react";
import { pageIsThisComputer } from "@/lib/companion-bridge";
import { t } from "@/lib/i18n";
import { useStore } from "@/state/store";
import { useWindowPlace, windowPlaceName } from "../WindowPlaceTitle";

export type PlaceKind = "computer" | "cloud" | "team" | "server";

export interface SettingsPlace {
  name: string;
  kind: PlaceKind;
  color: string | null;
  /** a renamed workspace of this computer's own draws its initials */
  named: boolean;
}

function useClientServerName(): string | null {
  const [name, setName] = useState<string | null>(null);
  useEffect(() => {
    const client = window.ogb?.remoteClient;
    if (!client?.active) return;
    let alive = true;
    void client.state().then((state) => { if (alive) setName(state.serverName || endpointHost(state.endpoint)); }).catch(() => {});
    return () => { alive = false; };
  }, []);
  return name;
}

function endpointHost(endpoint: string | undefined): string | null {
  try { return endpoint ? new URL(endpoint).host || null : null; } catch { return null; }
}

/** The place on screen as Settings names it: the same name as the rail and the title bar, This computer by default. */
export function useSettingsPlace(): SettingsPlace {
  const { state } = useStore();
  const place = useWindowPlace();
  const clientServer = useClientServerName();
  const team = state.config?.team?.name;
  if (pageIsThisComputer()) {
    const name = place ? windowPlaceName(place, undefined) : t("rail.thisComputer");
    return { name, kind: "computer", color: place?.color ?? null, named: Boolean(place?.profileName) };
  }
  if (state.config?.cloudHome) {
    const name = place ? windowPlaceName(place, team) : team || t("cloudSetup.myCloud");
    return { name, kind: team ? "team" : "cloud", color: place?.color ?? null, named: true };
  }
  const name = place?.name || clientServer || (typeof location === "undefined" ? "" : location.host) || t("rail.thisComputer");
  return { name, kind: "server", color: place?.color ?? null, named: true };
}

