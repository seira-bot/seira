import { t } from "@/lib/i18n";
import { readInterfaceMode, setInterfaceMode, type InterfaceMode } from "@/lib/interface-mode-core";
import { shortcutLetter } from "@/lib/keyboard-shortcuts";
import { dismissToast, showToast } from "@/lib/power";

export const VIEW_MODES: readonly InterfaceMode[] = ["simple", "advanced", "panel"];
export const VIEW_UNDO_MS = 8000;

export const viewName = (mode: InterfaceMode) => t(`settings.interfaceMode.${mode}`);

const typing = (target: EventTarget | null) =>
  target instanceof HTMLElement && (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));

let endUndo: (() => void) | null = null;

/** The one switch behind the profile menu and Ctrl K: it says what changed, and Undo or Ctrl/Cmd+Z (outside a text box)
 * puts back the view from before. */
export function switchView(next: InterfaceMode): void {
  endUndo?.();
  const before = readInterfaceMode();
  if (before === next) {
    showToast(t("viewSwitch.already", { view: viewName(next) }));
    return;
  }
  setInterfaceMode(next);
  const undo = () => {
    endUndo?.();
    setInterfaceMode(before);
    showToast(t("viewSwitch.undone", { view: viewName(before) }));
  };
  const onKey = (event: KeyboardEvent) => {
    if (event.defaultPrevented || !(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey) return;
    if (shortcutLetter(event) !== "z" || typing(event.target)) return;
    event.preventDefault();
    undo();
  };
  const shown = showToast(t("viewSwitch.switched", { view: viewName(next) }), {
    ttl: VIEW_UNDO_MS,
    actions: [{ label: t("common.undo"), quiet: true, run: undo }],
  });
  const timer = setTimeout(() => endUndo?.(), VIEW_UNDO_MS);
  const keys = typeof window === "undefined" ? null : window;
  keys?.addEventListener("keydown", onKey);
  endUndo = () => {
    endUndo = null;
    clearTimeout(timer);
    keys?.removeEventListener("keydown", onKey);
    dismissToast(shown);
  };
}
