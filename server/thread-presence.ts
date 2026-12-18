// When a person last had each conversation in front of them: wrote in it from any channel, or opened or read it in the app.
// A conversation nobody has in front of them (a teammate's delegated work, a routine) needs no warm engine.

const SEEN_MAX = 2_000;
const sightings = new Map<string, number>();
const seenListeners = new Set<(threadId: string) => void>();
/** Sends a script made with nobody reading the conversation after it (`seira run --json`), by thread and send id. */
const unwatchedSends = new Set<string>();

/** The last time a person asked something in a thread, from any channel; a turn nobody asked for clears it. Each ask is
 * also a sighting, which that clearing leaves standing, except an ask that came as an unwatched send. */
export const personAsks = new (class extends Map<string, number> {
  override set(threadId: string, at: number): this {
    sight(threadId, at);
    return super.set(threadId, at);
  }

  /** An ask nobody watches: recorded as an ask, but no sighting, so the thread's engine closes as an unwatched one. */
  setUnwatched(threadId: string, at: number): this {
    return super.set(threadId, at);
  }
})();

const sendKey = (threadId: string, sendId: string) => `${threadId}\n${sendId}`;

/** This send (by its send id) comes from a script nobody watches: the ask it starts is no sighting. */
export function markUnwatchedSend(threadId: string, sendId: string): void {
  const key = sendKey(threadId, sendId);
  unwatchedSends.delete(key);
  unwatchedSends.add(key);
  if (unwatchedSends.size > SEEN_MAX) unwatchedSends.delete(unwatchedSends.values().next().value!);
}

/** Whether this send was marked unwatched; the mark is used up. */
export function takeUnwatchedSend(threadId: string, sendId: string | undefined): boolean {
  return sendId !== undefined && unwatchedSends.delete(sendKey(threadId, sendId));
}

function sight(threadId: string, at: number): void {
  sightings.delete(threadId);
  sightings.set(threadId, at);
  if (sightings.size > SEEN_MAX) sightings.delete(sightings.keys().next().value!);
}

/** A person had this thread in front of them: opened or read it in the app, or asked in it. Listeners hear an open or a
 * read, not an ask: an ask starts a turn of its own. */
export function sawThread(threadId: string, at: number = Date.now()): void {
  sight(threadId, at);
  for (const listener of seenListeners) {
    try { listener(threadId); } catch (error) { console.warn(`thread presence: ${(error as Error).message}`); }
  }
}

/** Hears every thread a person opens, reads or is active in; returns the unsubscribe. */
export function onThreadSeen(listener: (threadId: string) => void): () => void {
  seenListeners.add(listener);
  return () => seenListeners.delete(listener);
}

/** Whether a person wrote in, opened or read this thread within the last `ms`. */
export function seenWithin(threadId: string, ms: number, now: number = Date.now()): boolean {
  return now - (sightings.get(threadId) ?? -Infinity) <= ms;
}

export function forgetPresence(): void {
  sightings.clear();
  personAsks.clear();
  unwatchedSends.clear();
}
