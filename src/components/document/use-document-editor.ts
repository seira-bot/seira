import { useEffect, useReducer, useRef } from "react";

import type { DocumentState } from "../../../shared/document";
import { readDocument, uploadDocumentPicture, writeDocument } from "@/state/documents";
import { DocumentSession } from "./document-session";

export type { EditorNote } from "./document-session";

/** Edits one document. What the person types shows at once and goes to the server a moment later, one write at a time. */
export function useDocumentEditor(doc: DocumentState | null, replace: (doc: DocumentState) => void) {
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  const show = useRef(replace);
  show.current = replace;
  const kept = useRef<DocumentSession | null>(null);
  if (doc && kept.current?.documentId !== doc.id) {
    kept.current?.close();
    kept.current = new DocumentSession(doc, {
      write: (seq, ops, title, key) => writeDocument(doc.id, seq, ops, title, key),
      read: () => readDocument(doc.id),
      upload: (file) => uploadDocumentPicture(doc.id, file),
      saved: (next) => show.current(next),
    });
  }
  const session = kept.current;

  useEffect(() => { if (doc) kept.current?.receive(doc); }, [doc]);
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
