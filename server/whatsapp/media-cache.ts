import { randomBytes } from "node:crypto";
import { closeSync, openSync, renameSync, rmSync, utimesSync } from "node:fs";
import { join } from "node:path";

import { WA_MAX_DOWNLOAD_BYTES } from "../../shared/whatsapp-wire.ts";
import type { ChatStore, MessageKey, StoredMedia } from "./chat-store.ts";
import type { WhatsAppDriver, WhatsAppRequestError } from "./driver.ts";
import { checkFile, deleteMediaFiles, deleteUnfinishedDownloads, listMediaFiles } from "./media-files.ts";

/** Above this size of the folder, the least recently used files go until it is below `MEDIA_CACHE_LOW_BYTES`. */
export const MEDIA_CACHE_HIGH_BYTES = 2 * 1024 ** 3;
export const MEDIA_CACHE_LOW_BYTES = 1.5 * 1024 ** 3;

/** Downloads that run at the same time. The engine runs a limited number of commands, and messages must still leave. */
const MAX_DOWNLOADS = 4;

export type MediaCacheOptions = {
  store: ChatStore;
  driver: Pick<WhatsAppDriver, "request">;
  maxFileBytes?: number;
  highBytes?: number;
  lowBytes?: number;
  now?: () => number;
  /** Gets one fixed-label line when files cannot be deleted. The line has no message content. */
  log?: (line: string) => void;
};

/**
 * - `not_found`: there is no such message, or it is private, deleted or expired. Also when that happened during the
 *   download, and when WhatsApp no longer has the file.
 * - `no_media`: the message has no file that can be downloaded.
 * - `wrong_hash`: the bytes are not the file of the message.
 * - `cleared`: the downloaded files were cleared while this download ran. Ask again to download it fresh.
 * - `closed`: the cache was closed.
 * - Every other error is the one of the engine.
 */
export type MediaCacheError = WhatsAppRequestError | "no_media" | "wrong_hash" | "cleared" | "closed";

export type MediaCacheResult =
  | { ok: true; path: string; mime: string; name: string | null }
  | { ok: false; error: MediaCacheError };

export interface MediaCache {
  /**
   * The file of a message, downloaded when it is not in the cache. Its bytes were just compared with the hash of the
   * message. The file can be deleted at any time after this, so read it at once and do not keep the path.
   */
  file(message: MessageKey): Promise<MediaCacheResult>;
  /** The bytes of the files in the cache now. */
  downloadedBytes(): number;
  /**
   * Deletes the downloaded files. A download that runs finishes without being kept. Returns false when a file could
   * not be deleted.
   */
  clear(): boolean;
  /** Ends every download and deletes what it wrote. */
  close(): void;
}

const isSame = (a: MessageKey, b: MessageKey) => a.numberId === b.numberId && a.chat === b.chat && a.id === b.id && a.sender === b.sender;

type Fetched = "ok" | MediaCacheError;

/**
 * The media cache in `wa/media/`. A file has the SHA-256 of its bytes as its name, and its modification time is the
 * time of its last use.
 *
 * A download goes to a file with another name, which gets its final name only after its bytes were checked and only
 * while its message is still in the store. Opening the cache deletes the downloads that never ended, and the files that
 * no stored message uses: the process can end between the deletion of a message and that of its file.
 */
export function openMediaCache(options: MediaCacheOptions): MediaCache {
  const { store, driver } = options;
  const { mediaDir } = store;
  const maxFileBytes = options.maxFileBytes ?? WA_MAX_DOWNLOAD_BYTES;
  const highBytes = options.highBytes ?? MEDIA_CACHE_HIGH_BYTES;
  const lowBytes = options.lowBytes ?? MEDIA_CACHE_LOW_BYTES;
  const now = options.now ?? Date.now;
  const log = options.log ?? ((line: string) => console.warn(`whatsapp media: ${line}`));

  /** The running download of each file, by its hash. */
  const running = new Map<string, { message: MessageKey; ref: string; generation: number; done: Promise<Fetched> }>();
  const unfinished = new Set<string>();
  const waiting: (() => void)[] = [];
  let free = MAX_DOWNLOADS;
  let closed = false;
  /** Changes when the person clears the cache, so a download that runs does not bring its file back. */
  let generation = 0;

  function attempt(deletion: () => void): boolean {
    try {
      deletion();
      return true;
    } catch {
      log("a file could not be deleted");
      return false;
    }
  }

  const remove = (path: string) => attempt(() => rmSync(path, { force: true }));

  /** `keep` is in use now, so it stays also when it alone is above the limit. */
  function trim(keep?: string): void {
    try {
      const files = listMediaFiles(mediaDir);
      let total = files.reduce((sum, file) => sum + file.size, 0);
      if (total <= highBytes) return;
      for (const file of files.sort((a, b) => a.usedAt - b.usedAt)) {
        if (total < lowBytes) return;
        if (file.sha256 === keep) continue;
        if (remove(join(mediaDir, file.sha256))) total -= file.size;
      }
    } catch {
      log("the folder could not be trimmed");
    }
  }

  async function turn(): Promise<() => void> {
    if (free > 0) free -= 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    return () => {
      const next = waiting.shift();
      if (next) next();
      else free += 1;
    };
  }

  const current = (message: MessageKey, sha256: string) => store.media(message)?.sha256 === sha256;

  async function download(message: MessageKey, sha256: string, ref: string): Promise<Fetched> {
    const at = generation;
    const end = await turn();
    const path = join(mediaDir, `${randomBytes(16).toString("hex")}.part`);
    try {
      if (closed) return "closed";
      if (generation !== at) return "cleared";
      if (!current(message, sha256)) return "not_found";
      // The engine writes only to a file that exists. So after `remove` a late download cannot bring the file back.
      closeSync(openSync(path, "wx", 0o600));
      unfinished.add(path);
      const answer = await driver.request({ type: "download", number: message.numberId, ref, path });
      if (closed) return "closed";
      if (generation !== at) return "cleared";
      if (!answer.ok) return answer.error;
      const check = await checkFile(path, sha256, maxFileBytes);
      if (closed) return "closed";
      if (generation !== at) return "cleared";
      if (check !== "ok") return check === "missing" ? "failed" : check;
      // Nothing may wait between this check and the new name: a deletion after it finds the file.
      if (!current(message, sha256)) return "not_found";
      const used = new Date(now());
      utimesSync(path, used, used);
      renameSync(path, join(mediaDir, sha256));
      trim(sha256);
      return "ok";
    } catch {
      return generation !== at ? "cleared" : "failed";
    } finally {
      if (unfinished.delete(path)) remove(path);
      end();
    }
  }

  /** Requests for one file share a download. When it fails for another message, this one can still have a file. */
  async function fetch(message: MessageKey, sha256: string, ref: string): Promise<Fetched> {
    for (;;) {
      const other = running.get(sha256);
      if (!other) break;
      const result = await other.done;
      // A download from before a clear is asked for again, so a click right after Clear gets a fresh one.
      if (other.generation !== generation) continue;
      if (result === "ok" || closed) return result;
      if (isSame(other.message, message) || (other.ref === ref && result !== "not_found")) return result;
    }
    const at = generation;
    const done = download(message, sha256, ref).finally(() => running.delete(sha256));
    running.set(sha256, { message, ref, generation: at, done });
    return done;
  }

  async function cached(sha256: string): Promise<boolean> {
    const path = join(mediaDir, sha256);
    const check = await checkFile(path, sha256, maxFileBytes);
    if (check === "ok") {
      const used = new Date(now());
      utimesSync(path, used, used);
      return true;
    }
    if (check !== "missing") remove(path);
    return false;
  }

  async function file(message: MessageKey): Promise<MediaCacheResult> {
    const fail = (error: MediaCacheError): MediaCacheResult => ({ ok: false, error });
    if (closed) return fail("closed");
    const media: StoredMedia | undefined = store.media(message);
    if (!media) return fail("not_found");
    const { sha256, ref } = media;
    if (!sha256) return fail("no_media");
    if (media.size > maxFileBytes) return fail("too_large");
    if (!(await cached(sha256).catch(() => false))) {
      if (!ref) return fail("no_media");
      const fetched = await fetch(message, sha256, ref);
      if (fetched !== "ok") return fail(fetched);
    }
    if (closed) return fail("closed");
    if (!current(message, sha256)) return fail("not_found");
    return { ok: true, path: join(mediaDir, sha256), mime: media.mime, name: media.name };
  }

  attempt(() => deleteUnfinishedDownloads(mediaDir));
  attempt(() => deleteMediaFiles(mediaDir, listMediaFiles(mediaDir).flatMap(({ sha256 }) => (store.usesMedia(sha256) ? [] : [sha256]))));
  trim();

  return {
    file,
    downloadedBytes() {
      try {
        return listMediaFiles(mediaDir).reduce((sum, file) => sum + file.size, 0);
      } catch {
        return 0;
      }
    },
    clear() {
      generation += 1;
      const files = attempt(() => deleteMediaFiles(mediaDir, listMediaFiles(mediaDir).map(({ sha256 }) => sha256)));
      const parts = attempt(() => deleteUnfinishedDownloads(mediaDir));
      return files && parts;
    },
    close() {
      closed = true;
      for (const path of unfinished) remove(path);
      for (const next of waiting.splice(0)) next();
    },
  };
}
