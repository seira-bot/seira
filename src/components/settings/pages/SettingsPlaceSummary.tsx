import { useSyncExternalStore } from "react";
import { desktopAppVersion } from "@/lib/app-links";
import { t } from "@/lib/i18n";
import { readSkin, SKIN_MODE, subscribeSkin } from "@/lib/skins";
import { ServerUpdateRow } from "../../ServerUpdateRow";
import { StatusDot } from "../../SettingsPrimitives";
import { versionLine, type SettingsPlace } from "../settings-context";
import { serverUpdatesShown } from "../server-updates";
import { useSettingsShell } from "../settings-shell";
import day from "./overview-day.webp";
import night from "./overview-night.webp";

export function overviewVersion(place: SettingsPlace): string {
  return place.kind === "computer" ? versionLine(desktopAppVersion()) : versionLine();
}

function placeStatus(place: SettingsPlace, connected: boolean) {
  if (!connected) return t("settings.overview.offline");
  if (place.kind === "computer") return t("settings.overview.updatesWithApp");
  if (place.kind === "server") return t("settings.place.running");
  return t("settings.place.alwaysOn");
}

const landscape = () => SKIN_MODE[readSkin()] === "dark" ? night : day;

export function SettingsPlaceSummary({ connected }: { connected: boolean }) {
  const { ctx, place } = useSettingsShell();
  const art = useSyncExternalStore(subscribeSkin, landscape, () => night);
  const version = overviewVersion(place);
  const group = place.kind === "server" ? t("remote.client.server.option")
    : place.kind === "team" ? t("settings.overview.teamCloud")
    : place.kind === "cloud" ? t("engines.cloud") : null;
  return (
    <section data-settings-block="version" data-settings-place-summary={place.kind}
      className="@container/place relative isolate flex min-w-0 scroll-mt-4 flex-col justify-center overflow-hidden rounded-xl bg-menu">
      <img alt="" aria-hidden="true" src={art} width={1800} height={450}
        className="pointer-events-none absolute inset-0 -z-10 size-full object-cover object-[62%_center] [mask-image:linear-gradient(to_right,transparent_28%,currentColor_69%)] rtl:-scale-x-100 @max-[480px]/place:[mask-image:linear-gradient(to_right,transparent_52%,currentColor_94%)]" />
      <div className="flex min-h-[clamp(160px,25cqw,200px)] w-3/5 flex-col justify-center py-5 ps-7 text-[12px] leading-4 text-ink-secondary [overflow-wrap:anywhere] @max-[480px]/place:w-4/5 @max-[480px]/place:ps-4">
        <p data-settings-scope="" className="font-medium">
          <StatusDot tone={connected ? "success" : "warning"} />
          {placeStatus(place, connected)}
          {group && <span> · {group}</span>}
        </p>
        <h3 className="mb-4 mt-2 text-[20px] font-semibold leading-7 tracking-[-0.01em] text-ink">{place.name}</h3>
        {serverUpdatesShown(place, ctx) ? <ServerUpdateRow title={version} /> : <p>{version}</p>}
      </div>
    </section>
  );
}
