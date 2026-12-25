import { join } from "node:path";

import { ATTACHMENTS_DIR, deleteAttachment } from "../attachments.ts";
import { threadsReferencing } from "../message-db.ts";

const RETRY_MS = 5000;

export interface PictureReleaseDeps {
  /** Names the owner in a warning, such as "whiteboards". */
  label: string;
  pending(): readonly string[];
  done(name: string): void;
  /** Whether the owner still holds the picture. */
  holds(name: string): boolean;
  /** The names the server must never delete. Null while the server starts. */
  kept?(): ReadonlySet<string> | null;
  /** Removes the file. Returns true when it is gone. */
  release?(name: string): boolean;
}

/** Deletes the stored pictures that their owner gave up and that no message or kept file holds, and tries again later when that fails. */
export function createPictureRelease(deps: PictureReleaseDeps) {
  const release = deps.release ?? ((name: string) => deleteAttachment(join(ATTACHMENTS_DIR, name)));
  let queued: ReturnType<typeof setTimeout> | null = null;
  let retry: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  const keptNow = (): ReadonlySet<string> | null => {
    try {
      return deps.kept?.() ?? null;
    } catch {
      return null;
    }
  };
  const drain = () => {
    if (closed || retry) return;
    const kept = keptNow();
    let failed = !kept;
    if (kept) {
      for (const name of deps.pending()) {
        try {
          const held = kept.has(name) || threadsReferencing(name).length > 0 || deps.holds(name);
          if (held || release(name)) deps.done(name);
          else failed = true;
        } catch (error) {
          failed = true;
          console.warn(`${deps.label}: could not release a picture`, error);
        }
      }
    }
    if (failed) {
      retry = setTimeout(() => {
        retry = null;
        drain();
      }, RETRY_MS);
      retry.unref();
    }
  };
  return {
    schedule(): void {
      if (closed || queued) return;
      queued = setTimeout(() => {
        queued = null;
        drain();
      }, 0);
      queued.unref();
    },
    stop(): void {
      closed = true;
      if (queued) clearTimeout(queued);
      if (retry) clearTimeout(retry);
    },
  };
}
