import { useCallback, useEffect, useRef, useState } from "react";

import type { GuestEditing } from "../../shared/document-guests";
import { listenLiveFrames } from "@/lib/live-events";
import { api } from "@/state/api";

export const guestsPath = (documentId: string) => `/api/documents/${encodeURIComponent(documentId)}/guests`;

export interface GuestEditingView {
  /** Null until it is read, and when it can't be read. */
  editing: GuestEditing | null;
  failed: boolean;
  /** Editing was on in this window's sight, and the service ended it. */
  ended: boolean;
  load(): Promise<void>;
  /** Puts in the answer of a change. */
  replace(editing: GuestEditing): void;
}

/** Whether guests can edit a document, read again whenever the server says that it changed, and every `everyMs`. */
export function useGuestEditing(documentId: string, enabled: boolean, everyMs?: number): GuestEditingView {
  const [view, setView] = useState<{ editing: GuestEditing | null; failed: boolean; ended: boolean }>({ editing: null, failed: false, ended: false });
  const asked = useRef(0);
  const replace = useCallback((editing: GuestEditing) => {
    asked.current++;
    setView((before) => ({ editing, failed: false, ended: editing.status === null && (before.ended || before.editing?.status?.state === "open") }));
  }, []);
  const load = useCallback(async () => {
    const mine = ++asked.current;
    try {
      const editing = await api<GuestEditing>(guestsPath(documentId));
      if (mine === asked.current) replace(editing);
    } catch {
      if (mine === asked.current) setView((before) => ({ ...before, failed: true }));
    }
  }, [documentId, replace]);
  useEffect(() => {
    if (!enabled) return;
    setView({ editing: null, failed: false, ended: false });
    void load();
    const stop = listenLiveFrames({
      onFrame: (frame) => { if (frame.kind === "document.guests" && frame.documentId === documentId) void load(); },
      onMissedFrames: () => void load(),
    });
    return () => { asked.current++; stop(); };
  }, [documentId, enabled, load]);
  const watching = enabled && everyMs !== undefined && Boolean(view.editing?.status || view.editing?.checking);
  useEffect(() => {
    if (!watching) return;
    const timer = setInterval(() => void load(), everyMs);
    return () => clearInterval(timer);
  }, [watching, everyMs, load]);
  return { ...view, load, replace };
}
