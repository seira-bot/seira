import type { ChatStore } from "./chat-store.ts";
import type { WhatsAppDriver, WhatsAppDriverEvent, WhatsAppEventToken } from "./driver.ts";
import { importHistory, yieldToEventLoop } from "./history-import.ts";

/** Waits between two tries to answer an event while the pipe to the engine is full. */
const BUSY_RETRY_MS = 100;
const BUSY_RETRIES = 50;

export type ChatStoreEventsOptions = {
  /** Gets one fixed-label line when an answer does not reach the engine. The line has no message content. */
  log?: (line: string) => void;
  /** Gets the progress (0 to 1) of a history import, after the batch that carries it is stored. */
  onHistoryProgress?: (numberId: string, progress: number, last: boolean) => void;
  /** Lets other work run between two batches of an import. Tests replace it. */
  yieldToLoop?: () => Promise<void>;
};

/**
 * Connects the engine to the chat store. A message goes into the store first, in one transaction, and
 * only then does the server answer `stored`, so the engine confirms it to WhatsApp after it is safe.
 * If the store fails, the answer is `failed` and the engine keeps the message unconfirmed.
 *
 * Only `msg`, `history`, `reaction`, `poll_vote` and `group` are handled here. Another event that needs an answer (`newsletter`,
 * `call`) gets none yet: the engine keeps it unconfirmed until a later slice stores it.
 *
 * A `history` batch goes into the store in chunks of at most `HISTORY_BATCH_MESSAGES` messages, with a yield to the
 * event loop between two chunks. Batches run one after another, in the order they came, and a live message
 * is stored at once between two chunks. The answer comes after the whole batch is stored.
 *
 * When an answer does not reach the engine, the store writes one fixed-label line to the log. The event then
 * stays unconfirmed until the engine restarts.
 *
 * Returns a function that detaches the store.
 */
export function attachChatStore(driver: WhatsAppDriver, store: ChatStore, options: ChatStoreEventsOptions = {}): () => void {
  let stopped = false;
  const log = options.log ?? ((line: string) => console.warn(`whatsapp store: ${line}`));

  function answer(token: WhatsAppEventToken, outcome: "stored" | "duplicate" | "discarded" | "failed", tries = 0): void {
    if (stopped) return;
    const result = driver.acknowledge(token, outcome);
    if (result === "sent") return;
    if (result === "busy" && tries < BUSY_RETRIES) {
      setTimeout(() => answer(token, outcome, tries + 1), BUSY_RETRY_MS).unref();
      return;
    }
    // `busy` after the last try, `refused` or `failed`: the event stays unconfirmed. Log the reason, not the event.
    log(result === "busy" ? "the engine pipe stayed full: an event stays unconfirmed" : `an answer was ${result}: an event stays unconfirmed`);
  }

  /** History batches run one at a time, so a batch never overtakes an older one. */
  let historyQueue: Promise<void> = Promise.resolve();

  function enqueueHistory(event: Extract<WhatsAppDriverEvent, { type: "history" }>): void {
    historyQueue = historyQueue.then(async () => {
      if (stopped) return;
      let outcome: "stored" | "duplicate" | "discarded" | "failed";
      try {
        outcome = await importHistory(store, event.number, event.messages, { yieldToLoop: options.yieldToLoop ?? yieldToEventLoop });
      } catch {
        outcome = "failed";
      }
      if (outcome !== "failed" && event.progress !== undefined) {
        try {
          options.onHistoryProgress?.(event.number, event.progress, event.last);
        } catch {
          // A broken listener must not stop the import.
        }
      }
      answer(event.ackToken, outcome);
    });
  }

  const stop = driver.onEvent((event: WhatsAppDriverEvent) => {
    if (event.type === "group") {
      try {
        store.upsertGroup(event.number, {
          chat: event.chat,
          kind: event.kind,
          title: event.title,
          parent: event.parent,
          memberCount: event.member_count,
          weAdmin: event.we_admin,
          adminsOnly: event.admins_only,
          ephemeralSecs: event.ephemeral_secs,
          members: event.members,
        });
      } catch {
        // The next group event repeats the details. The log has no content to add.
      }
      return;
    }
    if (event.type === "history") {
      enqueueHistory(event);
      return;
    }
    if (event.type !== "msg" && event.type !== "reaction" && event.type !== "poll_vote") return;
    let outcome: "stored" | "duplicate" | "discarded" | "failed";
    try {
      if (event.type === "reaction") outcome = store.storeReaction(event.number, event);
      else if (event.type === "poll_vote") outcome = store.storeVote(event.number, event);
      else outcome = store.store(event.number, event.message, event.source).outcome;
    } catch {
      outcome = "failed";
    }
    answer(event.ackToken, outcome);
  });

  return () => {
    stopped = true;
    stop();
  };
}
