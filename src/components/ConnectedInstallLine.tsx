import { t } from "@/lib/i18n";
import { usePlaceLook } from "@/lib/place-look";
import { useDesktopCapabilities, windowFramed } from "./DesktopCapabilities";
import { PlaceMark } from "./PlacesRail";
import { useSettingsPlace } from "./settings/settings-place";
import { useWindowPlace } from "./WindowPlaceTitle";

/** The Seira install this page sends to, under the composer, so a person with more than one sees it before they send.
 * A framed window names it in its top bar already. */
export function ConnectedInstallLine() {
  const place = useSettingsPlace();
  const look = usePlaceLook();
  const { capabilities } = useDesktopCapabilities();
  const windowPlace = useWindowPlace();
  if (windowPlace && windowFramed(capabilities)) return null;
  const label = t("composer.connectedTo", { place: place.name });
  return <div data-connected-install={place.kind} title={label}
    className="pointer-events-auto relative mt-1.5 flex min-w-0 items-center justify-center gap-1.5 text-[12px] leading-4 text-ink-tertiary">
    <PlaceMark place={{ kind: place.kind, name: place.name, named: place.named || undefined, color: look?.color ?? place.color }} size={14} />
    <span className="min-w-0 truncate">{label}</span>
  </div>;
}
