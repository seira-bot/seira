import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import { api, ApiError } from "@/state/api";
import { useRemovedWhatsAppNumbers } from "@/lib/whatsapp-numbers";
import type { WhatsAppImport } from "../../shared/whatsapp-import";

const ROUTE = "/api/whatsapp/imports";
export const WHATSAPP_IMPORT_POLL_MS = 3_000;
/** While nothing arrives, or after a read that failed. */
export const WHATSAPP_IMPORT_SLOW_POLL_MS = 30_000;
const READ_TIMEOUT_MS = 15_000;

export interface WhatsAppImportsControls {
  imports: readonly WhatsAppImport[];
  /** Hides the card of a number for good. The import goes on. */
  close: (number: string) => void;
  /** Reads again now, for a number that was just linked. */
  refresh: () => void;
}

/** The imports of older messages while `enabled`: read once, again when the window gets the focus, and until all are done. A number
 * that is removed takes its card with it, and Undo brings it back. */
export function useWhatsAppImports(enabled: boolean): WhatsAppImportsControls {
  const [all, setImports] = useState<readonly WhatsAppImport[]>([]);
  const removed = useRemovedWhatsAppNumbers();
  const imports = useMemo(() => all.filter(({ number }) => !removed.has(number)), [all, removed]);
  /** Closed here. A read that was on its way must not bring the card back. */
  const closed = useRef<Set<string>>(new Set());
  const again = useRef<() => void>(() => {});

  useEffect(() => {
    if (!enabled) {
      setImports([]);
      return undefined;
    }
    let stop = new AbortController();
    let over = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    /** The last answer had a card. One empty answer after it can be a server that is just starting WhatsApp. */
    let had = false;
    const read = async () => {
      clearTimeout(timer);
      stop.abort();
      const mine = stop = new AbortController();
      let next: number | null = null;
      try {
        const answer = await api<{ imports: WhatsAppImport[] }>(ROUTE, { background: true, signal: mine.signal, timeoutMs: READ_TIMEOUT_MS });
        if (over || mine.signal.aborted) return;
        const shown = answer.imports.filter(({ number }) => !closed.current.has(number));
        setImports(shown);
        if (shown.some(({ state }) => state === "running")) next = WHATSAPP_IMPORT_POLL_MS;
        else if (shown.some(({ state }) => state === "stopped") || (had && answer.imports.length === 0)) next = WHATSAPP_IMPORT_SLOW_POLL_MS;
        had = answer.imports.length > 0;
      } catch (error) {
        if (over || mine.signal.aborted) return;
        if (error instanceof ApiError && error.status >= 400 && error.status < 500) setImports([]);
        else next = WHATSAPP_IMPORT_SLOW_POLL_MS;
      }
      if (next !== null) timer = setTimeout(() => void read(), next);
    };
    const now = () => void read();
    again.current = now;
    window.addEventListener("focus", now);
    now();
    return () => {
      over = true;
      stop.abort();
      clearTimeout(timer);
      again.current = () => {};
      window.removeEventListener("focus", now);
    };
  }, [enabled]);

  const close = useCallback((number: string) => {
    closed.current.add(number);
    setImports((list) => list.filter((one) => one.number !== number));
    void api(`/api/whatsapp/numbers/${encodeURIComponent(number)}/import`, { method: "DELETE" }).catch((error: unknown) => {
      // Gone already is as good as closed.
      if (error instanceof ApiError && error.status === 404) return;
      closed.current.delete(number);
      again.current();
    });
  }, []);
  const refresh = useCallback(() => again.current(), []);

  return { imports, close, refresh };
}
