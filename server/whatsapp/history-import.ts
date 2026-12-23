import type { WaMessage } from "../../shared/whatsapp-wire.ts";
import { type ChatStore, HISTORY_BATCH_MESSAGES, type StoreOutcome } from "./chat-store.ts";

/** Lets timers, I/O and other requests run before the next batch. */
export const yieldToEventLoop = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

export type HistoryImportOptions = {
  /** Receives the media that no stored message uses any more, after each batch. */
  removeMedia?: (hashes: string[]) => void;
  yieldToLoop?: () => Promise<void>;
};

/**
 * Stores older messages that the phone sent after linking. It writes at most `HISTORY_BATCH_MESSAGES` messages per
 * transaction and yields to the event loop between two batches. Messages keep the source `history`, so no bot turn starts.
 *
 * A failure throws. The batches before it stay stored, and the caller does not confirm the event, so the engine sends
 * it again. A message that is already stored is a `duplicate` and changes nothing.
 */
export async function importHistory(
  store: ChatStore,
  numberId: string,
  messages: readonly WaMessage[],
  options: HistoryImportOptions = {},
): Promise<StoreOutcome> {
  const pause = options.yieldToLoop ?? yieldToEventLoop;
  let stored = false;
  let duplicate = false;
  for (let start = 0; start < messages.length; start += HISTORY_BATCH_MESSAGES) {
    if (start > 0) await pause();
    const { outcome, droppedMedia } = store.storeMany(numberId, messages.slice(start, start + HISTORY_BATCH_MESSAGES), "history");
    if (droppedMedia.length > 0) options.removeMedia?.(droppedMedia);
    if (outcome === "stored") stored = true;
    else if (outcome === "duplicate") duplicate = true;
  }
  return stored || messages.length === 0 ? "stored" : duplicate ? "duplicate" : "discarded";
}
