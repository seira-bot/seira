import { Columns2 } from "lucide-react";
import { t } from "@/lib/i18n";
import type { InterfaceMode } from "@/lib/interface-mode-core";
import { VIEW_MODES, viewName } from "@/lib/view-switch";
import type { SidebarMenuItem } from "./SidebarPopoverMenu";

/** The profile menu's quick switch between the views, then Compare views…, which opens Settings › Appearance › View. */
export function viewMenuItems(current: InterfaceMode, { onSwitch, onCompare }: {
  onSwitch: (mode: InterfaceMode) => void;
  onCompare: () => void;
}): SidebarMenuItem[] {
  return [
    {
      key: "view", label: t("settings.interfaceMode.title"), note: t("viewSwitch.help"), onSelect: () => {},
      segments: VIEW_MODES.map((mode) => ({
        key: `view-${mode}`, label: viewName(mode), checked: mode === current,
        onSelect: () => { if (mode !== current) onSwitch(mode); },
      })),
    },
    { key: "compare-views", label: t("viewSwitch.compare"), icon: <Columns2 size={16} />, onSelect: onCompare },
  ];
}

/** The profile button's own words in Panel, where the view is not plain from the layout: "Panel view". */
export const viewButtonLine = (mode: InterfaceMode): string | null => (mode === "panel" ? t("viewSwitch.button", { view: viewName(mode) }) : null);
