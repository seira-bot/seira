import { createPortal } from "react-dom";

import { closeSheet, useOpenSheet } from "@/lib/sheet-open";
import { SheetPaneScreen } from "../lazy-screens";

/** Shows the sheet open in this chat inside the page pane. Without one it renders nothing and listens to nothing. */
export function SheetPaneHost({ threadId, pane, canWrite }: { threadId: string | undefined; pane: HTMLElement | null; canWrite: boolean }) {
  const sheetId = useOpenSheet(threadId);
  if (!sheetId || !pane || !threadId) return null;
  return createPortal(
    <SheetPaneScreen key={sheetId} threadId={threadId} sheetId={sheetId} canWrite={canWrite} onClose={() => closeSheet(threadId, sheetId)} />,
    pane,
  );
}
