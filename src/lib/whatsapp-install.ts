import { useCallback, useEffect, useState } from "react";

import { api, ApiError } from "@/state/api";
import type { WhatsAppInstall, WhatsAppInstallFailure, WhatsAppInstallView } from "../../shared/whatsapp-app";

const ROUTE = "/api/whatsapp/install";
export const WHATSAPP_INSTALL_POLL_MS = 1_000;
export const WHATSAPP_INSTALL_RETRY_MS = 5_000;
const READ_TIMEOUT_MS = 15_000;

export interface WhatsAppInstallControls {
  /** Null while nothing can be offered: not read yet, refused, or no build for this computer. */
  state: WhatsAppInstall | null;
  install: () => void;
  installFromFile: (file: File) => void;
}

const refused = (error: unknown): boolean => error instanceof ApiError && error.status >= 400 && error.status < 500;

/**
 * The install as the server reports it. While `enabled`, it reads the state once, again when the window gets the focus,
 * and every second while an install runs.
 */
export function useWhatsAppInstall(enabled: boolean): WhatsAppInstallControls {
  const [view, setView] = useState<WhatsAppInstallView | null>(null);
  /** Shown while the request that starts an install has no answer yet. A read in that time could say "not installed". */
  const [sending, setSending] = useState<WhatsAppInstall | null>(null);
  const [problem, setProblem] = useState<WhatsAppInstallFailure | null>(null);
  const waiting = sending !== null;

  useEffect(() => {
    if (!enabled || waiting) return undefined;
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let reading = false;
    const read = async (background: boolean) => {
      if (reading) return;
      reading = true;
      clearTimeout(timer);
      let again: number | null = null;
      try {
        const next = await api<WhatsAppInstallView>(ROUTE, { background, signal: stop.signal, timeoutMs: READ_TIMEOUT_MS });
        if (stop.signal.aborted) return;
        setView(next);
        if (next.phase === "installing" || next.phase === "installed") setProblem(null);
        if (next.phase === "installing") again = WHATSAPP_INSTALL_POLL_MS;
      } catch (error) {
        if (stop.signal.aborted) return;
        if (refused(error)) setView(null);
        else again = WHATSAPP_INSTALL_RETRY_MS;
      }
      reading = false;
      if (again !== null) timer = setTimeout(() => void read(true), again);
    };
    const onFocus = () => void read(true);
    window.addEventListener("focus", onFocus);
    void read(false);
    return () => {
      stop.abort();
      clearTimeout(timer);
      window.removeEventListener("focus", onFocus);
    };
  }, [enabled, waiting]);

  const totalMb = view && "totalMb" in view ? view.totalMb : 0;
  const start = useCallback((shown: WhatsAppInstall, path: string, init: RequestInit) => {
    setProblem(null);
    setSending(shown);
    void api<WhatsAppInstallView>(path, { ...init, method: "POST" })
      .then(setView, (error: unknown) => setProblem(error instanceof ApiError && error.body?.code === "download" ? "download" : "check"))
      .finally(() => setSending(null));
  }, []);

  const install = useCallback(() => start({ phase: "installing", step: "download", doneMb: 0, totalMb }, ROUTE, {}), [start, totalMb]);
  const installFromFile = useCallback((file: File) => start(
    { phase: "installing", step: "check", doneMb: totalMb, totalMb },
    `${ROUTE}/file`,
    { body: file, headers: { "content-type": "application/octet-stream" } },
  ), [start, totalMb]);

  const known = view === null || view.phase === "unavailable" ? null : view;
  const failed: WhatsAppInstall | null = problem && (known?.phase === "idle" || known?.phase === "failed") ? { phase: "failed", reason: problem, totalMb } : null;
  return { state: enabled ? sending ?? failed ?? known : null, install, installFromFile };
}
