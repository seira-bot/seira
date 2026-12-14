import { Trash2 } from "lucide-react";

import { t } from "@/lib/i18n";
import { useStoreDispatch } from "@/state/store-select";

/** The + menu's "Trash": opens the Trash list in the app settings. */
export function SidebarTrashItem({ itemClass, onClose }: { itemClass: string; onClose: () => void }) {
  const dispatch = useStoreDispatch();
  return (
    <button
      onClick={() => {
        onClose();
        dispatch({ type: "toggleAppSettings", open: true, section: "data", anchor: "trash" });
      }}
      role="menuitem"
      className={itemClass}
    >
      <Trash2 size={16} className="text-ink-secondary" />
      <span className="flex-1">{t("sidebar.trash")}</span>
    </button>
  );
}
