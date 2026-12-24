import { useCallback, useEffect, useRef, useState } from "react";
import { flushSync } from "react-dom";

import type { DocumentBlock, DocumentOp, DocumentState } from "../../../shared/document";
import { writeDocument } from "@/state/documents";
import { typingAfterFailure, withChanges, type Draft, type LocalChange } from "./local-changes";

export type EditorNote = "conflict" | "refused" | "failed" | null;

const TYPING_MS = 600;

/** Edits one document: typed text waits a moment and goes out in one batch, a change of shape (a new block, a move, a
 * type) goes out at once with the typing before it. One write is in flight at a time, and each starts from the newest
 * document, so the server's per-block check refuses only what someone else changed under the person.
 *
 * A change of shape shows at once, before the server answers, so the next letter already has its block. A new block gets
 * an id here and keeps it for as long as the document is open; `serverIds` has the id the server gave it. */
export function useDocumentEditor(doc: DocumentState | null, replace: (doc: DocumentState) => void) {
  const latest = useRef(doc);
  latest.current = doc;
  const drafts = useRef(new Map<string, Draft>());
  const changes = useRef<LocalChange[]>([]);
  // The document a change in flight was made on. Another window's news can arrive with the change already in it.
  const held = useRef<DocumentState | null>(null);
  const serverIds = useRef(new Map<string, string>());
  const localIds = useRef(new Map<string, string>());
  const made = useRef(0);
  const chain = useRef<Promise<unknown>>(Promise.resolve());
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [, redraw] = useState(0);
  const [saving, setSaving] = useState(0);
  const [note, setNote] = useState<EditorNote>(null);

  // A draft of a block that is gone, or that already reads the same, has nothing left to say.
  useEffect(() => {
    if (!doc) return;
    if (changes.current.length) return;
    const byId = new Map(doc.blocks.map((block) => [localIds.current.get(block.id) ?? block.id, block]));
    for (const [id, draft] of drafts.current) {
      const block = byId.get(id);
      if (!block || block.text === draft.text) drafts.current.delete(id);
    }
  }, [doc]);

  const toServer = (id: string) => serverIds.current.get(id) ?? id;
  const toLocal = (id: string) => localIds.current.get(id) ?? id;
  const forServer = (op: DocumentOp): DocumentOp => ({
    ...op,
    ...("id" in op ? { id: toServer(op.id) } : {}),
    ...("after" in op && op.after ? { after: toServer(op.after) } : {}),
  } as DocumentOp);

  const send = useCallback((change: LocalChange | null, title?: string, titleBase?: number): Promise<boolean> => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    const job = chain.current.then(async (): Promise<boolean> => {
      const current = latest.current;
      if (!current || (change && !changes.current.includes(change))) return false;
      const present = new Set(current.blocks.map((block) => toLocal(block.id)));
      // Typing made on top of a change that still waits goes out after that change.
      const typing = change?.typed ?? (changes.current.length ? new Map<string, Draft>() : drafts.current);
      const typed = [...typing].filter(([id]) => present.has(id)).map(([id, draft]): [string, Draft] => [id, { ...draft }]);
      const ops: DocumentOp[] = [...typed.map(([id, draft]): DocumentOp => ({ op: "update", id, set: { text: draft.text } })), ...(change?.ops ?? [])].map(forServer);
      if (!ops.length && title === undefined) return false;
      const base = Math.min(current.seq, titleBase ?? current.seq, ...typed.map(([, draft]) => draft.base));
      let undone = false;
      // What the page shows now goes back to typing on the saved blocks.
      const undo = () => {
        if (!change) return;
        const blocks = current.blocks.map((block) => ({ ...block, id: toLocal(block.id) }));
        drafts.current = typingAfterFailure(blocks, changes.current, drafts.current);
        changes.current = [];
        undone = true;
      };
      if (change) held.current = current;
      setSaving((count) => count + 1);
      try {
        const saved = await writeDocument(current.id, base, ops, title);
        latest.current = saved.doc;
        const refusedIds = new Set((saved.refused ?? []).map((one) => one.id && toLocal(one.id)).filter(Boolean));
        let dropped = false;
        if (change && saved.refused === null) {
          changes.current = changes.current.filter((one) => one !== change);
          change.added.forEach((id, index) => {
            const real = saved.added[index];
            if (real) { serverIds.current.set(id, real); localIds.current.set(real, id); }
          });
        } else undo();
        replace(saved.doc);
        for (const id of change ? [...drafts.current.keys()] : typed.map(([one]) => one)) {
          const now = drafts.current.get(id);
          if (!now) continue;
          if (refusedIds.has(id)) dropped = true;
          if (refusedIds.has(id) || (!change && saved.refused === null && now.text === typed.find(([one]) => one === id)![1].text)) drafts.current.delete(id);
          else if (saved.refused || typed.some(([one]) => one === id)) now.base = saved.doc.seq;
        }
        if (saved.refused) {
          setNote(saved.refused.some((one) => one.code === "document_changed") ? "conflict" : "refused");
          // The rest of the typing goes again only when the batch changed: without that it would be refused the same way.
          if (drafts.current.size && (dropped || change)) schedule();
          return false;
        }
        setNote((was) => (was === "failed" ? null : was));
        if (drafts.current.size) schedule();
        return true;
      } catch {
        undo();
        setNote("failed");
        return false;
      } finally {
        if (change) held.current = null;
        // An undone change shows before the next key, which would go to a block that is gone.
        if (undone) flushSync(() => redraw((n) => n + 1));
        else redraw((n) => n + 1);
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
    timer.current = setTimeout(() => { timer.current = null; void sendRef.current(null); }, TYPING_MS);
  };

  // Typing left when the pane closes still goes out.
  useEffect(() => () => {
    if (timer.current) { clearTimeout(timer.current); timer.current = null; }
    if (drafts.current.size) void sendRef.current(null);
  }, []);

  return {
    saving: saving > 0,
    note,
    clearNote: () => setNote(null),
    /** The blocks to show: the saved ones with the changes that still wait for the server. */
    blocks(saved: DocumentState): DocumentBlock[] {
      const blocks = (held.current ?? saved).blocks.map((block) => ({ ...block, id: toLocal(block.id) }));
      return changes.current.length ? withChanges(blocks, changes.current) : blocks;
    },
    /** The text to show: the person's unsaved typing, or the text of a block from `blocks`. */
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
    /** Makes a change of shape now and sends it, with the typing waiting before it. `added` has the ids of the new blocks
     * here. Ops carry the text they change themselves, so a refused change leaves the person's typing as it was. */
    change(ops: readonly DocumentOp[]): { added: string[]; saved: Promise<boolean> } {
      const added = ops.filter((op) => op.op === "insert").map(() => `new${++made.current}`);
      const change: LocalChange = { typed: drafts.current, ops, added };
      drafts.current = new Map();
      changes.current = [...changes.current, change];
      redraw((n) => n + 1);
      return { added, saved: send(change) };
    },
    /** `base`: the document's seq when the person began to type the title, so a newer title is not written over. */
    rename: (title: string, base: number) => send(null, title, base),
    flush: () => send(null),
  };
}

export type DocumentEditor = ReturnType<typeof useDocumentEditor>;
