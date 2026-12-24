import { useSyncExternalStore } from "react";
import { holdSavedCopies, wipeSavedCopies, type SavedCopyHold } from "./saved-copy-db";
import type { SavedCopy, SavedOwner } from "./saved-copy";
import { released, waitedTooLong, type NewQueuedMessage, type QueueAsk, type QueuedMessage } from "./saved-queue";

/** How long a page waits for its saved copy before it goes on without one. */
const WAIT_MS = 500;
const CHANNEL = "seira-saved-copy", QUEUE_CHANNEL = "seira-saved-queue";
const NONE: readonly QueuedMessage[] = [];

/** What this page may do with the saved copies. `owner` comes from the server's own answer to this page, never from
 * what an earlier page kept. Without `saves`, the page only sends or cancels the messages that already wait: it writes no
 * copy and takes no new message. */
interface Page { hold: SavedCopyHold; owner: SavedOwner | null; openedAt: number; saves: boolean }

let page: Page | null = null, known: SavedOwner | null = null;
let ended = false;
let shown: SavedCopy | null = null;
let queued = NONE;
let channel: BroadcastChannel | null = null, queueChannel: BroadcastChannel | null = null;
const listeners = new Set<() => void>();

const changed = () => { for (const listener of listeners) listener(); };

function show(copy: SavedCopy | null): void {
  if (shown === copy) return;
  shown = copy;
  changed();
}

function showQueue(messages: readonly QueuedMessage[]): void {
  if (JSON.stringify(queued) === JSON.stringify(messages)) return;
  queued = messages;
  changed();
}

/** This page shows no copy and saves none from here on. */
export function stopSavedCopies(): void {
  ended = true;
  page?.hold.close();
  page = null;
  show(null);
  showQueue(NONE);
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
  queueChannel ??= typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(QUEUE_CHANNEL);
  if (queueChannel) queueChannel.onmessage = () => void readQueue();
  const opening = holdSavedCopies(indexedDB, stopSavedCopies);
  const begin = (hold: SavedCopyHold, saves: boolean) => {
    if (ended) hold.close();
    else page = { hold, owner: known, openedAt: Date.now(), saves };
  };
  const hold = await within(opening, null);
  if (hold) return begin(hold, true);
  // It opens after the session was read, so it must not save (see `holdSavedCopies`). What a sign-out deleted is not
  // there any more, so what still waits can go out.
  void opening.then((late) => { begin(late, false); return readQueue(); }).catch(() => {});
}

/** Puts `owner`'s copy on screen, if there is one, until the server's own answer replaces it. */
export async function showSavedCopy(owner: SavedOwner | null): Promise<void> {
  known = owner;
  const mine = page;
  if (!mine || !owner) return;
  mine.owner = owner;
  if (!mine.saves) return void readQueue();
  const [copy] = await Promise.all([within(mine.hold.read(owner), null), within(readQueue(), NONE)]);
  if (page === mine) show(copy);
}

export const dropSavedCopy = () => show(null);

export const savedCopyOwner = () => page?.owner ?? null;
export const savedCopyOpenedAt = () => page?.openedAt ?? 0;

/** A copy that cannot be written ends saving for this page, and the messages that wait stay. One that a wipe refused ends both. */
export async function writeSavedCopy(copy: SavedCopy): Promise<void> {
  const mine = page;
  if (!mine?.saves) return;
  const written = await mine.hold.write(copy).catch(() => { mine.saves = false; });
  if (written === false && page === mine) stopSavedCopies();
}

/** The person signed out here, or the server ended the session: every copy this address holds goes, in every window. */
export async function endSavedCopies(): Promise<void> {
  if (!savedCopiesHere()) return;
  stopSavedCopies();
  channel ??= typeof BroadcastChannel === "undefined" ? null : new BroadcastChannel(CHANNEL);
  channel?.postMessage("ended");
  await within(wipeSavedCopies(indexedDB), undefined);
}

/** The messages that wait for this page's server and person, read again from the disk. */
export async function readQueue(): Promise<readonly QueuedMessage[]> {
  const mine = page;
  if (!mine?.owner) return NONE;
  const messages = await mine.hold.queued(mine.owner).catch(() => null);
  if (page !== mine || !messages) return NONE;
  showQueue(messages);
  return messages;
}

async function queueChanged(): Promise<void> {
  await readQueue();
  queueChannel?.postMessage("changed");
}

/** Keeps a message on this device until Seira is connected. False when it could not be kept: the text is still the person's. */
export async function queueMessage(message: NewQueuedMessage): Promise<boolean> {
  const mine = page;
  if (!mine?.owner || !mine.saves || !(await mine.hold.enqueue(mine.owner, message).catch(() => false))) return false;
  await queueChanged();
  return true;
}

/** `change` as in `changeQueued` of the hold; it sees the message as the disk has it now, whatever another window did. Null
 * when the message was deleted or left as it is; false when this page could not write, so the disk may still have the old one. */
export async function changeQueuedMessage(id: string, change: (message: QueuedMessage) => QueuedMessage | null | undefined): Promise<QueuedMessage | null | false> {
  const mine = page;
  if (!mine?.owner) return false;
  const made = await mine.hold.changeQueued(mine.owner, id, change).catch(() => false as const);
  await queueChanged();
  return page === mine && made;
}

/** A message that may just have reached the server stays. */
export const cancelQueuedMessage = (id: string) => changeQueuedMessage(id, (message) => (message.state === "sending" && !waitedTooLong(message) ? undefined : null));

/** The person asked for it to go out now, and said yes to `asks`. */
export const releaseQueuedMessage = (id: string, asks: readonly QueueAsk[]) => changeQueuedMessage(id, (message) => (message.state === "gone" ? undefined : released(message, asks)));

export const queuedMessages = () => queued;

export function subscribeSavedCopies(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export const useQueuedMessages = () => useSyncExternalStore(subscribeSavedCopies, queuedMessages, () => NONE);

export function useSavedCopy(): SavedCopy | null {
  return useSyncExternalStore(subscribeSavedCopies, () => shown, () => null);
}
