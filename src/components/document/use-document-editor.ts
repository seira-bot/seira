import { useEffect, useReducer, useRef } from "react";

import type { DocumentState } from "../../../shared/document";
import { readDocument, uploadDocumentPicture, writeDocument } from "@/state/documents";
import { KeptShelf } from "./document-kept";
import { DocumentSession } from "./document-session";

export type { EditorNote } from "./document-session";

/** What waits for the person's choice stays while the document is closed, until the window reloads. */
const kept = new KeptShelf();

/** Edits one document. What the person types shows at once and goes to the server a moment later, one write at a time. */
export function useDocumentEditor(doc: DocumentState | null, replace: (doc: DocumentState) => void) {
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  const show = useRef(replace);
  show.current = replace;
  const held = useRef<DocumentSession | null>(null);
  if (doc && held.current?.documentId !== doc.id) {
    held.current?.close();
    held.current = new DocumentSession(doc, {
      write: (seq, ops, title, key) => writeDocument(doc.id, seq, ops, title, key),
      read: () => readDocument(doc.id),
      upload: (file) => uploadDocumentPicture(doc.id, file),
      saved: (next) => show.current(next),
    }, { kept });
  }
  const session = held.current;

  useEffect(() => { if (doc) held.current?.receive(doc); }, [doc]);
  useEffect(() => {
    if (!session) return;
    session.reopen();
    const stop = session.subscribe(redraw);
    // Typing left when the page closes still goes out.
    return () => { stop(); session.close(); };
  }, [session]);

  return {
    session,
    saving: session?.saving ?? false,
    note: session?.note ?? null,
    clearNote: () => session?.clearNote(),
    /** Undo and redo cover only this person's own changes, never a bot's. */
    undo: () => session?.undo(),
    redo: () => session?.redo(),
    canUndo: session?.canUndo ?? false,
    canRedo: session?.canRedo ?? false,
    /** `base`: the document's seq when the person began to type the title, so a newer title is not written over. */
    rename: async (title: string, base: number): Promise<boolean> => session?.rename(title, base) ?? false,
    flush: async (): Promise<boolean> => session?.flush() ?? false,
  };
}

export type DocumentEditor = ReturnType<typeof useDocumentEditor>;
