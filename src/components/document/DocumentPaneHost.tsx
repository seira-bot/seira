import { createPortal } from "react-dom";

import { closeDocument, useOpenDocument } from "@/lib/document-open";
import { DocumentPaneScreen } from "../lazy-screens";

/** Shows the document open in this chat inside the page pane. Without one it renders nothing and listens to nothing. */
export function DocumentPaneHost({ threadId, pane, canWrite }: { threadId: string | undefined; pane: HTMLElement | null; canWrite: boolean }) {
  const documentId = useOpenDocument(threadId);
  if (!documentId || !pane || !threadId) return null;
  return createPortal(
    <DocumentPaneScreen key={documentId} threadId={threadId} documentId={documentId} canWrite={canWrite} onClose={() => closeDocument(threadId, documentId)} />,
    pane,
  );
}
