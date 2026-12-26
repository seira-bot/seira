import { z } from "zod";

import { DOCUMENT_LIMITS as L, DOCUMENT_SAVE_KEY_PATTERN } from "../../shared/document.ts";
import { rowRate } from "../chat-apps.ts";
import type { DocumentGuestWrite, DocumentStore } from "./store.ts";

const MINUTE = 60_000;
/** What a write holds beside its ops. */
const AROUND_OPS = 1024;
const writeBody = z.strictObject({ key: z.string().regex(DOCUMENT_SAVE_KEY_PATTERN), base: z.number().int().min(0), ops: z.array(z.unknown()) });

const refuse = (code: string, message: string): DocumentGuestWrite => ({ ok: false, code: "refused", refused: [{ index: -1, code, message }] });
const parsed = (raw: Uint8Array): unknown => {
  try { return JSON.parse(Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8")); } catch { return null; }
};

/** The way in for a guest's writes: `raw` is `{key, base, ops}` as JSON, as the guest sent it.
 * Security: every write counts for the rate, also a refused one, and one that is too large is refused before it is read. */
export function createGuestWrites(deps: { store: Pick<DocumentStore, "guestWrite">; now?: () => number }) {
  const now = deps.now ?? Date.now;
  const ofGuest = rowRate(L.guestWritesPerMinute, MINUTE), ofDocument = rowRate(L.documentGuestWritesPerMinute, MINUTE);
  return {
    write(documentId: string, guest: string, raw: Uint8Array): DocumentGuestWrite {
      if (!ofGuest.take(JSON.stringify([documentId, guest]), now()) || !ofDocument.take(documentId, now())) return refuse("guest_rate", "Too many changes in a minute. Wait a moment.");
      if (raw.byteLength > L.guestBytes + AROUND_OPS) return refuse("too_big", `One change holds at most ${L.guestBytes / 1024} KB.`);
      const body = writeBody.safeParse(parsed(raw));
      if (!body.success) return refuse("bad_op", "Send key, base and ops.");
      return deps.store.guestWrite(documentId, { guest, ...body.data });
    },
  };
}
