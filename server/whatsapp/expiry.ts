import type { ChatStore } from "./chat-store.ts";
import { yieldToEventLoop } from "./history-import.ts";
import { deleteMediaFiles } from "./media-files.ts";

/** How often the server looks for disappearing messages that have expired. */
export const EXPIRY_PURGE_INTERVAL_MS = 60_000;

export type ExpiryPurgeOptions = {
  intervalMs?: number;
  /** Receives the media that no stored message uses any more. The default deletes the files in the store's media folder. */
  removeMedia?: (hashes: string[]) => void;
  yieldToLoop?: () => Promise<void>;
  /** Gets one fixed-label line when a run fails. The line has no message content. */
  log?: (line: string) => void;
};

/** Removes every expired message now, one batch per transaction, and returns how many it removed. */
export async function purgeExpiredMessages(store: ChatStore, options: Pick<ExpiryPurgeOptions, "removeMedia" | "yieldToLoop"> = {}): Promise<number> {
  const removeMedia = options.removeMedia ?? ((hashes: string[]) => deleteMediaFiles(store.mediaDir, hashes));
  const pause = options.yieldToLoop ?? yieldToEventLoop;
  let total = 0;
  for (;;) {
    const batch = store.purgeExpired();
    total += batch.removed;
    if (batch.droppedMedia.length > 0) removeMedia(batch.droppedMedia);
    if (!batch.more) return total;
    await pause();
  }
}

/** Runs the purge now and then on a timer. One run at a time. Returns a function that stops it. */
export function startExpiryPurge(store: ChatStore, options: ExpiryPurgeOptions = {}): () => void {
  const log = options.log ?? ((line: string) => console.warn(`whatsapp store: ${line}`));
  let stopped = false;
  let running = false;
  const run = async (): Promise<void> => {
    if (stopped || running) return;
    running = true;
    try {
      await purgeExpiredMessages(store, options);
    } catch {
      log("the purge of expired messages failed");
    } finally {
      running = false;
    }
  };
  void run();
  const timer = setInterval(() => void run(), options.intervalMs ?? EXPIRY_PURGE_INTERVAL_MS);
  timer.unref();
  return () => {
    stopped = true;
    clearInterval(timer);
  };
}
