import { useInterfaceMode } from "./interface-mode-core";
import { SIDEBAR_INLINE, useMediaQuery } from "./use-media-query";
import { useStoreSelector } from "@/state/store-select";

/** True when the three-pane Panel layout is on screen: Panel mode, a desktop width and the chat view. Anywhere else
 * Panel mode draws the Advanced layout. With `includeNarrow` it is also true on a narrow window, where Panel shows
 * one pane at a time. */
export function usePanelLayout(includeNarrow = false): boolean {
  const mode = useInterfaceMode();
  const wide = useMediaQuery(SIDEBAR_INLINE, false);
  const chat = useStoreSelector((state) => state.activeView === "chat");
  return mode === "panel" && (wide || includeNarrow) && chat;
}

/** True when Panel shows one pane at a time on a narrow window. */
export function usePanelPhone(): boolean {
  const wide = usePanelLayout();
  return usePanelLayout(true) && !wide;
}
