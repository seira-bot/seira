import { z } from "zod";

import { DOCUMENT_LIMITS as L } from "../../shared/document.ts";
import type { DocumentGuestWrite, DocumentStore } from "./store.ts";

const MINUTE = 60_000;
const baseField = z.number().int().min(0);

const refuse = (code: string, message: string): DocumentGuestWrite => ({ ok: false, code: "refused", refused: [{ index: -1, code, message }] });

/** The way in for a guest's writes. `base` and `ops` come as the guest sent them.
 * Security: every write counts for the rate, also a refused one. */
export function createGuestWrites(deps: { store: Pick<DocumentStore, "guestWrite">; now?: () => number }) {
  const now = deps.now ?? (() => performance.now());
  const recent = new Map<string, Array<{ guest: string; at: number }>>();
  /** What is refused here is not kept, so a flood of guests' names takes no memory. */
  const take = (documentId: string, guest: string): boolean => {
    const at = now(), taken = (recent.get(documentId) ?? []).filter((one) => at - one.at < MINUTE);
    const free = taken.length < L.documentGuestWritesPerMinute && taken.filter((one) => one.guest === guest).length < L.guestWritesPerMinute;
    if (free) taken.push({ guest, at });
    recent.set(documentId, taken);
    return free;
  };
  return {
    write(documentId: string, input: { guest: string; key: string; base: unknown; ops: unknown }): DocumentGuestWrite {
      if (!take(documentId, input.guest)) return refuse("guest_rate", "Too many changes in a minute. Wait a moment.");
      const base = baseField.safeParse(input.base);
      return base.success ? deps.store.guestWrite(documentId, { ...input, base: base.data }) : refuse("bad_seq", "base is the change of the version that the page showed.");
    },
  };
}
