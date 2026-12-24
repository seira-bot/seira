import { useEffect, useState } from "react";

import { api } from "@/state/api";
import type { WhatsAppActivityLine } from "../../shared/whatsapp-activity";

export const WHATSAPP_ACTIVITY_POLL_MS = 5_000;
const TIMEOUT_MS = 15_000;

export interface WhatsAppActivity {
  /** Newest first. Null until they were read for the first time. */
  lines: readonly WhatsAppActivityLine[] | null;
  /** The last read failed. The lines on the screen stay. */
  failed: boolean;
}

/** What bots did with one number. It reads again and again while the caller is on the screen. */
export function useWhatsAppActivity(numberId: string): WhatsAppActivity {
  const [activity, setActivity] = useState<WhatsAppActivity>({ lines: null, failed: false });

  useEffect(() => {
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    setActivity({ lines: null, failed: false });
    const follow = async (background: boolean) => {
      try {
        const { lines } = await api<{ lines: WhatsAppActivityLine[] }>(`/api/whatsapp/numbers/${encodeURIComponent(numberId)}/activity`, { background, signal: stop.signal, timeoutMs: TIMEOUT_MS });
        if (!stop.signal.aborted) setActivity({ lines, failed: false });
      } catch {
        if (!stop.signal.aborted) setActivity((current) => ({ ...current, failed: true }));
      }
      if (!stop.signal.aborted) timer = setTimeout(() => void follow(true), WHATSAPP_ACTIVITY_POLL_MS);
    };
    void follow(false);
    return () => {
      stop.abort();
      clearTimeout(timer);
    };
  }, [numberId]);

  return activity;
}
