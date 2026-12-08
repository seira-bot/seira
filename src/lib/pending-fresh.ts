import { api } from "@/state/api";

interface Pending {
  timer: ReturnType<typeof setTimeout>;
  send: () => Promise<void>;
}

const pending = new Map<string, Pending>();
const keyOf = (botId: string, threadId: string) => `${botId}\u0000${threadId}`;
let hooked = false;

function hookPageHide(): void {
  if (hooked || typeof window === "undefined") return;
  hooked = true;
  window.addEventListener("pagehide", () => { void flushAllPendingFresh(); });
}

/** Holds a start-fresh request for `delayMs`: nothing is sent while the person can still cancel it. */
export function deferStartFresh({ botId, threadId, delayMs, onError }: { botId: string; threadId: string; delayMs: number; onError: (message: string) => void }): void {
  const key = keyOf(botId, threadId);
  if (pending.has(key)) return;
  hookPageHide();
  const send = async () => {
    try {
      await api(`/api/bots/${botId}/start-fresh`, { method: "POST", body: JSON.stringify({ threadId }), keepalive: true });
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  pending.set(key, { send, timer: setTimeout(() => { void flushPendingFresh(botId, threadId); }, delayMs) });
}

export const hasPendingFresh = (botId: string, threadId: string): boolean => pending.has(keyOf(botId, threadId));

/** Drops the held request. True when there was one, so nothing reaches the server. */
export function cancelPendingFresh(botId: string, threadId: string): boolean {
  const key = keyOf(botId, threadId);
  const held = pending.get(key);
  if (!held) return false;
  clearTimeout(held.timer);
  pending.delete(key);
  return true;
}

/** Sends the held request now, if there is one, and settles when the server answered. */
export async function flushPendingFresh(botId: string, threadId: string | undefined): Promise<void> {
  if (threadId === undefined) return;
  const key = keyOf(botId, threadId);
  const held = pending.get(key);
  if (!held) return;
  clearTimeout(held.timer);
  pending.delete(key);
  await held.send();
}

export async function flushAllPendingFresh(): Promise<void> {
  const keys = [...pending.keys()];
  await Promise.all(keys.map((key) => {
    const held = pending.get(key);
    if (!held) return undefined;
    clearTimeout(held.timer);
    pending.delete(key);
    return held.send();
  }));
}
