import { useCallback, useEffect, useRef, useState } from "react";

import type { DocumentBlock, DocumentOp, DocumentState } from "../../../shared/document";
import { writeDocument } from "@/state/documents";

/** Text a person typed that is not saved yet, and the change number they started from. */
interface Draft { text: string; base: number }

export type EditorNote = "conflict" | "refused" | "failed" | null;

const TYPING_MS = 600;

/** Edits one document: typed text waits a moment and goes out in one batch, a change of shape (a new block, a move, a
 * type) goes out at once with the typing before it. One write is in flight at a time, and each starts from the newest
 * document, so the server's per-block check refuses only what someone else changed under the person. */
export function useDocumentEditor(doc: DocumentState | null, replace: (doc: DocumentState) => void) {
  const latest = useRef(doc);
  latest.current = doc;
  const drafts = useRef(new Map<string, Draft>());
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [, redraw] = useState(0);
  const [saving, setSaving] = useState(0);
  const [note, setNote] = useState<EditorNote>(null);

  // A draft of a block that is gone, or that already reads the same, has nothing left to say.
  useEffect(() => {
    if (!doc) return;
    const byId = new Map(doc.blocks.map((block) => [block.id, block]));
    for (const [id, draft] of drafts.current) {
      const block = byId.get(id);
      if (!block || block.text === draft.text) drafts.current.delete(id);
    }
  }, [doc]);

  const send = useCallback((extra: readonly DocumentOp[], title?: string, titleBase?: number): Promise<string[] | null> => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    const job = chain.current.then(async (): Promise<string[] | null> => {
      const current = latest.current;
      if (!current) return null;
      const present = new Set(current.blocks.map((block) => block.id));
      const typed = [...drafts.current].filter(([id]) => present.has(id)).map(([id, draft]): [string, Draft] => [id, { ...draft }]);
      const ops: DocumentOp[] = [...typed.map(([id, draft]): DocumentOp => ({ op: "update", id, set: { text: draft.text } })), ...extra];
      if (!ops.length && title === undefined) return null;
      const base = Math.min(current.seq, titleBase ?? current.seq, ...typed.map(([, draft]) => draft.base));
      setSaving((count) => count + 1);
      try {
        const saved = await writeDocument(current.id, base, ops, title);
        latest.current = saved.doc;
        replace(saved.doc);
        const refusedIds = new Set((saved.refused ?? []).map((one) => one.id).filter(Boolean));
        let dropped = false;
        for (const [id, sentDraft] of typed) {
          const now = drafts.current.get(id);
          if (!now) continue;
          if (refusedIds.has(id)) dropped = true;
          if (refusedIds.has(id) || (saved.refused === null && now.text === sentDraft.text)) drafts.current.delete(id);
          else now.base = saved.doc.seq;
        }
        if (saved.refused) {
          setNote(saved.refused.some((one) => one.code === "document_changed") ? "conflict" : "refused");
          // The rest of the typing goes again only when the batch changed: without that it would be refused the same way.
          if (drafts.current.size && (dropped || extra.length > 0)) schedule();
          redraw((n) => n + 1);
          return null;
        }
        setNote((was) => (was === "failed" ? null : was));
        if (drafts.current.size) schedule();
        redraw((n) => n + 1);
        return saved.added;
      } catch {
        setNote("failed");
        return null;
      } finally {
        setSaving((count) => count - 1);
      }
    });
    chain.current = job.catch(() => undefined);
    return job;
    // schedule is stable through the ref below.
  }, [replace]);

  const sendRef = useRef(send);
  sendRef.current = send;
  const schedule = () => {
    if (timer.current) clearTimeout(timer.current);
    timer.current = setTimeout(() => { timer.current = null; void sendRef.current([]); }, TYPING_MS);
  };

  // Typing left when the pane closes still goes out.
  useEffect(() => () => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    if (drafts.current.size) void sendRef.current([]);
  }, []);

  return {
    saving: saving > 0,
    note,
    clearNote: () => setNote(null),
    /** The text to show: the person's unsaved typing, or the saved text. */
    text: (block: Pick<DocumentBlock, "id" | "text">): string => drafts.current.get(block.id)?.text ?? block.text ?? "",
    type(id: string, text: string) {
      const current = latest.current;
      if (!current) return;
      const draft = drafts.current.get(id);
      if (draft) draft.text = text;
      else drafts.current.set(id, { text, base: current.seq });
      redraw((n) => n + 1);
      schedule();
    },
    /** Sends a change of shape together with the typing waiting before it. Answers the new block ids, or null. Ops
     * carry the text they change themselves, so a refused change leaves the person's typing as it was. */
    change: (ops: readonly DocumentOp[]) => send(ops),
    /** `base`: the document's seq when the person began to type the title, so a newer title is not written over. */
    rename: (title: string, base: number) => send([], title, base),
    flush: () => send([]),
  };
}

export type DocumentEditor = ReturnType<typeof useDocumentEditor>;
