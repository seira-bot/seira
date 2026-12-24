import type { ChatStore, StoreOutcome, StoreResult } from "./chat-store.ts";
import type { WhatsAppDriver, WhatsAppDriverEvent, WhatsAppEventToken } from "./driver.ts";
import { importHistory, yieldToEventLoop } from "./history-import.ts";
import { deleteMediaFiles } from "./media-files.ts";

/** Waits between two tries to answer an event while the pipe to the engine is full. */
const BUSY_RETRY_MS = 100;
const BUSY_RETRIES = 50;

export type ChatStoreEventsOptions = {
  /** Gets one fixed-label line when an answer does not reach the engine. The line has no message content. */
  log?: (line: string) => void;
  /**
   * Gets the progress (0 to 1) of a history import, after the batch that carries it is stored. `requested` is true for
   * older messages that a `history_request` asked for, and not for the chats that the phone sends after linking.
   */
  onHistoryProgress?: (numberId: string, progress: number, last: boolean, requested: boolean) => void;
  /** False while nobody knows whose phone the number has: nothing of it is stored, and the engine keeps it unconfirmed. */
  accepts?: (numberId: string) => boolean;
  /** Runs after the last batch of the answer to a `history_request` is stored, or when a batch of it could not be stored. */
  onRequested?: (numberId: string, request: string, stored: boolean) => void;
  /** Runs after each batch of the chats that the phone sends after linking, when it is stored. */
  onImported?: (numberId: string, last: boolean) => void;
  /** Runs after each event that was stored for the first time. */
  onStored?: (event: WhatsAppDriverEvent) => void;
  /** Lets other work run between two batches of an import. Tests replace it. */
  yieldToLoop?: () => Promise<void>;
};

/**
 * Connects the engine to the chat store. A message, a reaction or a poll vote goes into the store
 * first, in one transaction, and only then does the server answer `stored`, so the engine confirms it to WhatsApp
 * after it is safe.
 * If the store fails, the answer is `failed` and the engine keeps the message unconfirmed.
 *
 * A call becomes a message without text in the chat that rang. The offer and the missed call have one id, so they
 * are one message.
 *
 * A `history` batch goes into the store in chunks of at most `HISTORY_BATCH_MESSAGES` messages, with a yield to the
 * event loop between two chunks. Batches run one after another, in the order they came, and a live message
 * is stored at once between two chunks. The answer comes after the whole batch is stored.
 *
 * When a message is deleted for everyone, its media file is deleted too, unless another message uses it.
 *
 * When an answer does not reach the engine, the store writes one fixed-label line to the log. The event then
 * stays unconfirmed until the engine restarts.
 *
 * Returns a function that detaches the store.
 */
export function attachChatStore(driver: WhatsAppDriver, store: ChatStore, options: ChatStoreEventsOptions = {}): () => void {
  let stopped = false;
  const log = options.log ?? ((line: string) => console.warn(`whatsapp store: ${line}`));

  /** The messages are gone from the store already, so a file that stays must not change the answer to the engine. */
  function removeMedia(hashes: string[]): void {
    try {
      deleteMediaFiles(store.mediaDir, hashes);
    } catch {
      log("a media file could not be deleted");
    }
  }

  function stored({ outcome, droppedMedia }: StoreResult): StoreOutcome {
    removeMedia(droppedMedia);
    return outcome;
  }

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

  function storeEvent(event: Extract<WhatsAppDriverEvent, { type: "msg" | "newsletter" | "call" | "reaction" | "poll_vote" }>): StoreOutcome {
    switch (event.type) {
      case "msg":
        return stored(store.store(event.number, event.message, event.source));
      case "newsletter":
        return stored(store.storeNewsletter(event.number, {
          chat: event.chat,
          title: event.title,
          weAdmin: event.role === undefined ? undefined : event.role === "owner" || event.role === "admin",
          post: event.post,
          reactions: event.reactions,
        }));
      case "call":
        // WhatsApp does not always say who called in a group, so the chat stands for the caller.
        return store.store(event.number, { chat: event.chat, id: event.id, sender: event.chat, from_me: false, at: event.at, kind: "call" }, "live").outcome;
      case "reaction":
        return store.storeReaction(event.number, event);
      case "poll_vote":
        return store.storeVote(event.number, event);
    }
  }

  /** History batches run one at a time, so a batch never overtakes an older one. */
  let historyQueue: Promise<void> = Promise.resolve();

  function enqueueHistory(event: Extract<WhatsAppDriverEvent, { type: "history" }>): void {
    historyQueue = historyQueue.then(async () => {
      if (stopped) return;
      let outcome: "stored" | "duplicate" | "discarded" | "failed";
      try {
        outcome = await importHistory(store, event.number, event.messages, { removeMedia, yieldToLoop: options.yieldToLoop ?? yieldToEventLoop });
      } catch {
        outcome = "failed";
      }
      if (outcome !== "failed" && event.progress !== undefined) {
        try {
          options.onHistoryProgress?.(event.number, event.progress, event.last, event.id !== undefined);
        } catch {
          // A broken listener must not stop the import.
        }
      }
      if (outcome !== "failed" && event.id === undefined) {
        try {
          options.onImported?.(event.number, event.last);
        } catch {
          log("the progress of an import could not be written down");
        }
      }
      answer(event.ackToken, outcome);
      if (event.id !== undefined && (event.last || outcome === "failed")) options.onRequested?.(event.number, event.id, outcome !== "failed");
    });
  }

  const stop = driver.onEvent((event: WhatsAppDriverEvent) => {
    if ("number" in event && options.accepts?.(event.number) === false) {
      if ("ackToken" in event) answer(event.ackToken, "failed");
      return;
    }
    if (event.type === "group") {
      try {
        const { droppedMedia } = store.upsertGroup(event.number, {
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
        removeMedia(droppedMedia);
      } catch {
        // The next group event repeats the details. The log has no content to add.
      }
      return;
    }
    if (event.type === "history") {
      enqueueHistory(event);
      return;
    }
    if (event.type !== "msg" && event.type !== "newsletter" && event.type !== "call" && event.type !== "reaction" && event.type !== "poll_vote") return;
    let outcome: StoreOutcome | "failed";
    try {
      outcome = storeEvent(event);
    } catch {
      outcome = "failed";
    }
    answer(event.ackToken, outcome);
    if (outcome === "stored") options.onStored?.(event);
  });

  return () => {
    stopped = true;
    stop();
  };
}
