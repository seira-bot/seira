import { z } from "zod";

import { DOCUMENT_LIMITS as L } from "../../shared/document.ts";
import { rowRate } from "../chat-apps.ts";
import type { DocumentGuestWrite, DocumentStore } from "./store.ts";

const MINUTE = 60_000;
const baseField = z.number().int().min(0);

const refuse = (code: string, message: string): DocumentGuestWrite => ({ ok: false, code: "refused", refused: [{ index: -1, code, message }] });

/** The way in for a guest's writes. `base` and `ops` come as the guest sent them.
 * Security: every write counts for the rate, also a refused one. */
export function createGuestWrites(deps: { store: Pick<DocumentStore, "guestWrite">; now?: () => number }) {
  const now = deps.now ?? Date.now;
  const ofGuest = rowRate(L.guestWritesPerMinute, MINUTE), ofDocument = rowRate(L.documentGuestWritesPerMinute, MINUTE);
  return {
    write(documentId: string, input: { guest: string; key: string; base: unknown; ops: unknown }): DocumentGuestWrite {
      if (!ofGuest.take(JSON.stringify([documentId, input.guest]), now()) || !ofDocument.take(documentId, now())) return refuse("guest_rate", "Too many changes in a minute. Wait a moment.");
      const base = baseField.safeParse(input.base);
      return base.success ? deps.store.guestWrite(documentId, { ...input, base: base.data }) : refuse("bad_seq", "base is the change of the version that the page showed.");
    },
  };
}
