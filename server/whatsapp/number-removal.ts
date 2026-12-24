import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { encodeWaCommand } from "../../shared/whatsapp-wire.ts";
import { writeFileDurably } from "../atomic.ts";
import { ensurePrivateDir } from "../data-dir.ts";
import type { ChatStore } from "./chat-store.ts";
import type { WhatsAppDriver } from "./driver.ts";
import { deleteMediaFiles } from "./media-files.ts";
import type { NumbersConfigStore } from "./numbers-config.ts";

const FIRST_RETRY_MS = 1_000;
const MAX_RETRY_MS = 60_000;

export type NumberRemovalsOptions = {
  /** The `wa/` folder. */
  dir: string;
  store: Pick<ChatStore, "removeNumber" | "clearRemovedText" | "mediaDir">;
  numbers: Pick<NumbersConfigStore, "read" | "write">;
  driver: Pick<WhatsAppDriver, "unregister" | "request">;
  /** Gets one fixed-label line. The line has no number, no name and no message content. */
  log?: (line: string) => void;
};

export interface NumberRemovals {
  /**
   * Writes down the id of a number before it is linked. Until `keep`, the next start removes it like any other number
   * here, so a link that this server did not see to its end leaves no linked device behind. It throws when it could not
   * be written down: then do not start the link.
   */
  reserve(numberId: string): void;
  /** The number is linked and has its record. It throws when that could not be written down: then remove the number. */
  keep(numberId: string): void;
  /**
   * Removes a number for good. When it returns, the removal is on disk, the driver has forgotten the number, and its
   * records, chats and files are deleted. What fails is tried again. The linked device is signed out after that, as soon as
   * the engine can do it. A removed id is never used again: a new link of the same phone needs a new id.
   * It throws only when the removal could not be written down: then nothing was removed.
   */
  remove(numberId: string): void;
  /** The removals that are not finished. Never register one of these numbers. The engine must run to finish them. */
  pending(): readonly string[];
  /** Resolves when no removal is waiting, or when this was closed. */
  settled(): Promise<void>;
  /** Stops the retries. What is not finished stays on disk for the next start. */
  close(): void;
}

/**
 * The removals of WhatsApp numbers, and `wa/removals.json`, which holds the ids of those that are not finished.
 *
 * Opening it finishes what an earlier run could not: it deletes the records, chats and files of those numbers before it
 * returns, and then signs their devices out. Open it before a number is registered and before the chat store is attached.
 *
 * A file that does not parse is an error, and it stays as it is: an empty list would leave a removed number linked.
 */
export function openNumberRemovals(options: NumberRemovalsOptions): NumberRemovals {
  const { store, numbers, driver } = options;
  const file = join(options.dir, "removals.json");
  const log = options.log ?? ((line: string) => console.warn(`whatsapp removal: ${line}`));

  const unfinished = new Set(readRemovals(file));
  /** Numbers that are being linked now. */
  const reserved = new Set<string>();
  const timers = new Set<NodeJS.Timeout>();
  const idle: (() => void)[] = [];
  let closed = false;

  /** Writes down every number but `without`. */
  function save(without?: string): void {
    ensurePrivateDir(options.dir, { groupAccess: false });
    writeFileDurably(file, `${JSON.stringify({ numbers: [...unfinished, ...reserved].filter((id) => id !== without) })}\n`, { mode: 0o600 });
  }

  function attempt(step: () => void, failure: string): boolean {
    try {
      step();
      return true;
    } catch {
      log(failure);
      return false;
    }
  }

  /**
   * The local part of one removal. Each call does what is left of it and tells if everything is done. The chats and the
   * records do not wait for each other: a broken `numbers.json` must not keep the chats.
   */
  function localRemoval(numberId: string): () => boolean {
    let rows = false;
    let chats = false;
    let records = false;
    return () => {
      chats ||= attempt(() => {
        if (!rows) {
          const { droppedMedia } = store.removeNumber(numberId);
          rows = true;
          // Before the rewrite, which needs free space. A file that stays is unused, so the media cache deletes it when it opens.
          attempt(() => deleteMediaFiles(store.mediaDir, droppedMedia), "a media file could not be deleted");
        }
        store.clearRemovedText();
      }, "the chats could not be deleted yet");
      records ||= attempt(() => {
        const config = numbers.read();
        const kept = config.numbers.filter((number) => number.id !== numberId);
        if (kept.length < config.numbers.length) numbers.write({ numbers: kept });
      }, "the records could not be deleted yet");
      return chats && records;
    };
  }

  /** A logout is safe to repeat: the second one answers `not_linked`. */
  async function signOut(numberId: string): Promise<boolean> {
    // The engine never got an id that the wire format refuses, so it has no device for it.
    if (!encodeWaCommand({ type: "logout", id: "check", number: numberId }).ok) return true;
    try {
      const result = await driver.request({ type: "logout", number: numberId });
      return result.ok || result.error === "not_linked";
    } catch {
      return false;
    }
  }

  async function finish(numberId: string, erase: () => boolean, erased: boolean): Promise<void> {
    let signedOut = false;
    for (let retryMs = FIRST_RETRY_MS; ; retryMs = Math.min(MAX_RETRY_MS, retryMs * 2)) {
      signedOut ||= await signOut(numberId);
      if (closed) return;
      if (erased && signedOut && attempt(() => save(numberId), "a finished removal could not be written down yet")) {
        unfinished.delete(numberId);
        if (unfinished.size === 0) for (const done of idle.splice(0)) done();
        return;
      }
      if (retryMs === FIRST_RETRY_MS) log("a removal is not finished yet: it is tried again");
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          timers.delete(timer);
          resolve();
        }, retryMs);
        timer.unref?.();
        timers.add(timer);
      });
      erased ||= erase();
    }
  }

  /** The local part runs before this returns. */
  function begin(numberId: string): void {
    const erase = localRemoval(numberId);
    void finish(numberId, erase, erase());
  }

  for (const numberId of unfinished) {
    driver.unregister(numberId);
    begin(numberId);
  }

  return {
    reserve(numberId) {
      if (closed) throw new Error("The removals are closed.");
      reserved.add(numberId);
      try {
        save();
      } catch (error) {
        reserved.delete(numberId);
        throw error;
      }
    },
    keep(numberId) {
      if (closed) throw new Error("The removals are closed.");
      save(numberId);
      reserved.delete(numberId);
    },
    remove(numberId) {
      if (closed) throw new Error("The removals are closed.");
      if (unfinished.has(numberId)) return;
      unfinished.add(numberId);
      // A reserved number is on disk already.
      if (!reserved.delete(numberId)) {
        try {
          save();
        } catch (error) {
          unfinished.delete(numberId);
          throw error;
        }
      }
      driver.unregister(numberId);
      begin(numberId);
    },
    pending: () => [...unfinished],
    settled: () => (closed || unfinished.size === 0 ? Promise.resolve() : new Promise<void>((resolve) => idle.push(resolve))),
    close() {
      closed = true;
      for (const timer of timers) clearTimeout(timer);
      for (const done of idle.splice(0)) done();
    },
  };
}

function readRemovals(file: string): string[] {
  if (!existsSync(file)) return [];
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Error("wa/removals.json: The file is not valid JSON");
  }
  const ids = typeof raw === "object" && raw !== null ? (raw as { numbers?: unknown }).numbers : undefined;
  if (!Array.isArray(ids) || !ids.every((id): id is string => typeof id === "string" && id !== "")) {
    throw new Error("wa/removals.json: The file has no numbers list");
  }
  return ids;
}
