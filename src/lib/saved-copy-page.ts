import { useSyncExternalStore } from "react";
import { holdSavedCopies, wipeSavedCopies, type SavedCopyHold } from "./saved-copy-db";
import type { SavedCopy, SavedOwner } from "./saved-copy";

/** How long a page waits for its saved copy before it goes on without one. */
const WAIT_MS = 500;
const CHANNEL = "seira-saved-copy";

/** What this page may do with the saved copies. `owner` comes from the server's own answer to this page, never from
 * what an earlier page kept. */
interface Page { hold: SavedCopyHold; owner: SavedOwner | null; openedAt: number }

let page: Page | null = null;
let ended = false;
let shown: SavedCopy | null = null;
let channel: BroadcastChannel | null = null;
const listeners = new Set<() => void>();

function show(copy: SavedCopy | null): void {
  if (shown === copy) return;
  shown = copy;
  for (const listener of listeners) listener();
}

/** This page shows no copy and saves none from here on. */
export function stopSavedCopies(): void {
  ended = true;
  page?.hold.close();
  page = null;
  show(null);
}

export const savedCopiesHere = () => typeof window !== "undefined" && Boolean(window.ogb) && typeof indexedDB !== "undefined";

const within = <T,>(work: Promise<T>, fallback: T) => {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([work.catch(() => fallback), new Promise<T>((done) => { timer = setTimeout(() => done(fallback), WAIT_MS); })]).finally(() => clearTimeout(timer));
};

/** Await this before the session is read (see `holdSavedCopies`). */
export async function openSavedCopies(): Promise<void> {
  if (!savedCopiesHere() || page || ended) return;
  channel ??= typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(CHANNEL);
  if (channel) channel.onmessage = stopSavedCopies;
  let late = false;
  const hold = await within(holdSavedCopies(indexedDB, stopSavedCopies).then((made) => { if (late) made.close(); return made; }), null);
  late = !hold;
  if (!hold) return;
  if (ended) hold.close();
  else page = { hold, owner: null, openedAt: Date.now() };
}

/** Puts `owner`'s copy on screen, if there is one, until the server's own answer replaces it. */
export async function showSavedCopy(owner: SavedOwner | null): Promise<void> {
  const mine = page;
  if (!mine || !owner) return;
  mine.owner = owner;
  const copy = await within(mine.hold.read(owner), null);
  if (page === mine) show(copy);
}

export const dropSavedCopy = () => show(null);

export const savedCopyOwner = () => page?.owner ?? null;
export const savedCopyOpenedAt = () => page?.openedAt ?? 0;

/** A copy that cannot be written, or that a wipe refused, ends saving for this page. */
export async function writeSavedCopy(copy: SavedCopy): Promise<void> {
  const mine = page;
  if (!mine) return;
  if (!(await mine.hold.write(copy).catch(() => false)) && page === mine) stopSavedCopies();
}

/** The person signed out here, or the server ended the session: every copy this address holds goes, in every window. */
export async function endSavedCopies(): Promise<void> {
  if (!savedCopiesHere()) return;
  stopSavedCopies();
  channel ??= typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(CHANNEL);
  channel?.postMessage("ended");
  await within(wipeSavedCopies(indexedDB), undefined);
}

export function useSavedCopy(): SavedCopy | null {
  return useSyncExternalStore((listener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  }, () => shown, () => null);
}
