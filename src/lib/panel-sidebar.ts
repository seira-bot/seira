import { useInterfaceMode } from "./interface-mode-core";
import { SIDEBAR_INLINE, useMediaQuery } from "./use-media-query";

/** True when pane 1 is Panel's: Panel mode at a desktop width, on any page. Board, Inbox and Automations replace
 * panes 2 and 3 only, so the sidebar keeps its Panel rows there (`usePanelLayout` is the chat-only part). */
export function usePanelSidebar(includeNarrow = false): boolean {
  const mode = useInterfaceMode();
  const wide = useMediaQuery(SIDEBAR_INLINE, false);
  return mode === "panel" && (wide || includeNarrow);
}
