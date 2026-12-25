import { useEffect, useState } from "react";

import { DOCUMENT_LIMITS, type DocumentBlockContent, type DocumentImported, type DocumentState, type DocumentSummary } from "../../shared/document";
import type { ServerFrame } from "../../shared/wire";
import { openDocument } from "@/lib/document-open";
import { listenLiveFrames } from "@/lib/live-events";
import { randomUuid } from "@/lib/random-uuid";
import { api, ApiError } from "@/state/api";

export type DocumentView =
  | { status: "loading" | "failed" | "gone"; doc: null }
  | { status: "ready"; doc: DocumentState };

/** Makes an empty document in the conversation and shows it beside the chat. */
export async function createAndOpenDocument(threadId: string, title?: string): Promise<DocumentState> {
  const doc = await api<DocumentState>("/api/documents", { method: "POST", body: JSON.stringify({ threadId, ...(title ? { title } : {}) }) });
  openDocument(threadId, doc.id);
  return doc;
}

/** Makes a document from a Word file and shows it beside the chat. `dropped` counts what the document can't hold. */
export async function importDocument(threadId: string, file: File): Promise<DocumentImported> {
  const doc = await api<DocumentImported>(`/api/documents/import?threadId=${encodeURIComponent(threadId)}&name=${encodeURIComponent(file.name)}`, {
    method: "POST", body: file, headers: { "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
  });
  openDocument(threadId, doc.id);
  return doc;
}

export function listDocuments(threadId: string): Promise<DocumentSummary[]> {
  return api<{ documents: DocumentSummary[] }>(`/api/documents?threadId=${encodeURIComponent(threadId)}`).then((body) => body.documents ?? []);
}

export function recentDocuments(): Promise<DocumentSummary[]> {
  return api<{ documents: DocumentSummary[] }>("/api/documents?recent=1").then((body) => body.documents);
}

export function readDocument(documentId: string): Promise<DocumentState> {
  return api<DocumentState>(`/api/documents/${encodeURIComponent(documentId)}`);
}

/** Saves a batch of ops. A refusal because someone else changed a block answers with the newer document instead. */
export type DocumentSaved =
  | { doc: DocumentState; added: string[]; refused: null }
  | { doc: DocumentState; added: []; refused: { id?: string; code: string }[] };

export async function writeDocument(documentId: string, seq: number, ops: readonly unknown[], title?: string, key?: string): Promise<DocumentSaved> {
  try {
    const { added, ...doc } = await api<DocumentState & { added?: string[] }>(`/api/documents/${encodeURIComponent(documentId)}/write`, {
      method: "POST", body: JSON.stringify({ seq, ops, ...(title !== undefined ? { title } : {}), ...(key ? { key } : {}) }),
    });
    return { doc, added: added ?? [], refused: null };
  } catch (error) {
    const body = error instanceof ApiError && error.status === 409 ? error.body : undefined;
    const newer = body?.document as DocumentState | undefined;
    if (newer) return { doc: newer, added: [], refused: Array.isArray(body?.refused) ? (body.refused as { id?: string; code: string }[]) : [] };
    throw error;
  }
}

/** Takes back everything a bot's document card counts. */
export function undoDocumentWrite(writeId: string): Promise<{ restored: number; skipped: number }> {
  return api(`/api/documents/writes/${encodeURIComponent(writeId)}/undo`, { method: "POST" });
}

/** Stores a picture for the document and answers with the block an `insert` op puts it in. Throws an ApiError: its
 * status is 413 when the picture is over 10 MB, 507 when the server has no room, 400 when it is no PNG, JPEG, GIF or WebP. */
export async function uploadDocumentPicture(documentId: string, file: Blob): Promise<DocumentBlockContent & { type: "image"; attachment: string }> {
  if (file.size > DOCUMENT_LIMITS.pictureBytes) throw new ApiError("This picture is larger than 10 MB.", 413);
  const { attachment } = await api<{ attachment: string }>(`/api/documents/${encodeURIComponent(documentId)}/pictures?uploadId=${randomUuid()}`, {
    method: "POST", headers: { "content-type": file.type || "application/octet-stream" }, body: file,
  });
  return { type: "image", attachment };
}

export function deleteDocument(documentId: string): Promise<unknown> {
  return api(`/api/documents/${encodeURIComponent(documentId)}`, { method: "DELETE" });
}

/** Deletes the document only while nobody wrote in it. The server decides, so a change on its way is never lost. */
export function deleteUntouchedDocument(documentId: string): Promise<unknown> {
  return api(`/api/documents/${encodeURIComponent(documentId)}?untouched=1`, { method: "DELETE" });
}

const concerns = (frame: ServerFrame, documentId: string) => (frame.kind === "document.changed" || frame.kind === "document.deleted") && frame.documentId === documentId;

/** One document, loaded again whenever another window or a bot changes it. `replace` puts in the answer of a save. */
export function useDocument(documentId: string): { view: DocumentView; replace(doc: DocumentState): void; reload(): void } {
  const [view, setView] = useState<DocumentView>({ status: "loading", doc: null });
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let alive = true;
    let seq = -1;
    const load = () => {
      api<DocumentState>(`/api/documents/${encodeURIComponent(documentId)}`).then((doc) => {
        if (!alive || doc.seq < seq) return;
        seq = doc.seq;
        setView({ status: "ready", doc });
      }, (error: unknown) => {
        if (alive) setView({ status: error instanceof ApiError && error.status === 404 ? "gone" : "failed", doc: null });
      });
    };
    load();
    const stop = listenLiveFrames({
      onFrame: (frame) => {
        if (!concerns(frame, documentId)) return;
        if (frame.kind === "document.deleted") return void setView({ status: "gone", doc: null });
        if (frame.kind === "document.changed" && frame.documentSeq > seq) load();
      },
      onMissedFrames: load,
    });
    setView((current) => (current.status === "ready" && current.doc.id === documentId ? current : { status: "loading", doc: null }));
    return () => { alive = false; stop(); };
  }, [documentId, attempt]);
  return {
    view,
    replace: (doc) => setView((current) => (current.status === "ready" && current.doc.seq > doc.seq ? current : { status: "ready", doc })),
    reload: () => setAttempt((count) => count + 1),
  };
}

/** The documents of a conversation, newest first, read again when one is made, changed or deleted. */
export function useThreadDocuments(threadId: string | undefined, enabled: boolean): readonly DocumentSummary[] {
  const [docs, setDocs] = useState<readonly DocumentSummary[]>([]);
  useEffect(() => {
    if (!enabled || !threadId) return void setDocs([]);
    let alive = true;
    const read = () => { listDocuments(threadId).then((list) => { if (alive) setDocs([...list].sort((a, b) => b.updatedAt - a.updatedAt)); }, () => undefined); };
    read();
    const stop = listenLiveFrames({ onFrame: (frame) => { if ((frame.kind === "document.changed" || frame.kind === "document.deleted") && frame.threadId === threadId) read(); } });
    return () => { alive = false; stop(); };
  }, [threadId, enabled]);
  return docs;
}
