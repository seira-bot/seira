import { useSyncExternalStore } from "react";
import { cloudAsleep, onCloudPower, pageHidden } from "./cloud-power";
import { retryLiveEvents } from "./live-events";
import { readSessionState, type SessionState } from "./session";
import { noteSessionEnded } from "./session-ended";

/** How long the live stream may take to open before the server is asked whether it is there. */
export const FIRST_ASK_MS = 5_000;
/** The waits after a try without an answer. The last one repeats. */
export const RETRY_AFTER_MS = [5_000, 10_000, 30_000, 60_000] as const;
/** How long each try waits for an answer. The later ones wait longer, so a slow connection gets through in the end. */
const ANSWER_WITHIN_MS = [5_000, 10_000, 30_000] as const;

export interface ServerAnswer { down: boolean; trying: boolean }

const FINE: ServerAnswer = { down: false, trying: false };
let answer = FINE;
/** This page shows a signed-in person's copy without the server, so an answer that knows no session is not that server's. */
let withoutServer = false;
let watching = false, streamOpen = false, whenShown = false, tries = 0;
let timer: ReturnType<typeof setTimeout> | null = null, cancel: (() => void) | null = null;
const listeners = new Set<() => void>(), backListeners = new Set<() => void>(), liveListeners = new Set<() => void>();

const at = <T,>(steps: readonly T[]) => steps[Math.min(tries, steps.length - 1)]!;

function set(next: Partial<ServerAnswer>): void {
  const { down, trying } = { ...answer, ...next };
  if (down === answer.down && trying === answer.trying) return;
  answer = down || trying ? { down, trying } : FINE;
  for (const listener of listeners) listener();
}

function wait(ms: number): void {
  if (timer) clearTimeout(timer);
  timer = setTimeout(() => void ask(), ms);
}

/** Ends the try and the wait that are going on. */
function halt(): void {
  if (timer) clearTimeout(timer);
  timer = null;
  cancel?.();
  cancel = null;
}

function cameBack(): void {
  if (!answer.down) return;
  set({ down: false });
  for (const listener of backListeners) listener();
}

/** The session, or null when this try was ended. A refusal is an answer; a proxy's 502 for a server that is gone is none. */
async function readSession(): Promise<SessionState | null> {
  const stop = new AbortController();
  let ended = false;
  cancel = () => { ended = true; stop.abort(); };
  const limit = setTimeout(() => stop.abort(), at(ANSWER_WITHIN_MS));
  try {
    // Without `no-store`, Chrome keeps this waiting behind an earlier read of the same address that got no answer.
    const session = await readSessionState((url, init) => fetch(url, { ...init, cache: "no-store", signal: stop.signal }));
    return ended ? null : session;
  } finally {
    clearTimeout(limit);
  }
}

async function ask(): Promise<void> {
  if (!watching || streamOpen || answer.trying) return;
  // Asking would wake it, and nobody did anything here.
  if (cloudAsleep()) return wait(FIRST_ASK_MS);
  halt();
  whenShown = pageHidden();
  if (whenShown) return;
  set({ trying: true });
  const session = await readSession();
  if (!session) return;
  cancel = null;
  if (session.kind === "unreachable" || (withoutServer && session.kind === "loopback")) {
    set({ down: true, trying: false });
    wait(at(RETRY_AFTER_MS));
    tries += 1;
    return;
  }
  tries = 0;
  set({ trying: false });
  if (session.kind === "unauthenticated") {
    cameBack();
    return noteSessionEnded();
  }
  wait(FIRST_ASK_MS);
  if (!answer.down) return;
  cameBack();
  retryLiveEvents();
}

/** This page opened while its server did not answer. */
export function noteServerDown(): void {
  withoutServer = true;
  if (!streamOpen) set({ down: true });
}

/** The live data came. It can come before any try here found the server, and then nothing else says that it is back. */
export function noteLiveData(): void {
  for (const listener of liveListeners) listener();
}

export function onLiveData(listener: () => void): () => void {
  liveListeners.add(listener);
  return () => { liveListeners.delete(listener); };
}

/** Tries now, without waiting for the next turn. */
export function askServerNow(): void {
  if (answer.down) void ask();
}

/** The live stream opened: the server is there, however long its data takes. */
export function noteStreamOpen(): void {
  streamOpen = true;
  if (!watching) return;
  halt();
  tries = 0;
  set({ trying: false });
  cameBack();
}

/** A browser does not say why a stream failed: a server that is gone and a refusal look the same, so ask. */
export function noteStreamLost(): void {
  streamOpen = false;
  if (!answer.down) void ask();
}

/** Finds out whether the server is there while its saved copy is on screen. While it is not, the live stream waits for
 * this instead of trying on its own. Returns its end. */
export function watchServer(): () => void {
  watching = true;
  whenShown = false;
  tries = 0;
  wait(FIRST_ASK_MS);
  const shown = () => { if (!pageHidden() && (whenShown || answer.down)) void ask(); };
  // A stream that ends because the Cloud sleeps is not reported as lost, and the next one may never open.
  const stopPower = onCloudPower((asleep) => { if (asleep) streamOpen = false; else wait(FIRST_ASK_MS); });
  window.addEventListener("online", askServerNow);
  document.addEventListener("visibilitychange", shown);
  return () => {
    watching = false;
    halt();
    stopPower();
    window.removeEventListener("online", askServerNow);
    document.removeEventListener("visibilitychange", shown);
    const { down } = answer;
    set(FINE);
    if (down) retryLiveEvents();
  };
}

export const serverDown = () => answer.down;

/** Called when a server that did not answer is there again. What was asked before may never get an answer. */
export function onServerBack(listener: () => void): () => void {
  backListeners.add(listener);
  return () => { backListeners.delete(listener); };
}

export function useServerAnswer(): ServerAnswer {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
  }, () => answer, () => FINE);
}
