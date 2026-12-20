import { useInterfaceMode } from "./interface-mode-core";
import { SIDEBAR_INLINE, useMediaQuery } from "./use-media-query";
import { useStoreSelector } from "@/state/store-select";

/** True when the three-pane Panel layout is on screen: Panel mode, the chat view and a desktop width.
 * The owner list also uses Panel rows on narrow screens. */
export function usePanelLayout(includeNarrow = false): boolean {
  const mode = useInterfaceMode();
  const wide = useMediaQuery(SIDEBAR_INLINE, false);
  const chat = useStoreSelector((state) => state.activeView === "chat");
  return mode === "panel" && (wide || includeNarrow) && chat;
}
