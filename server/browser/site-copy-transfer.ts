// Open transfers of sign-ins from the owner's own computer. Security: each has a key pair of its own, and the private key
// lives only in this map, until the ticket is used or five minutes pass. It is never written or logged.
import { randomUUID } from "node:crypto";

import { siteCopyAAD, SITE_COPY_INFO, SITE_COPY_MAX_BYTES, type SiteCopyBinding } from "../../shared/site-copy-envelope.ts";
import { decodeBase64URL, hpkeSuite } from "../hpke.ts";

export const SITE_COPY_TICKET_MS = 5 * 60 * 1000;
const MAX_OPEN = 20;
const INFO = new TextEncoder().encode(SITE_COPY_INFO);

export interface SiteCopyTransfer extends SiteCopyBinding {
  /** The browser session the target used when the ticket was made. */
  browserSession: string;
  privateKey: CryptoKey;
  expiresAt: number;
}

export interface SiteCopyTransfers {
  issue(input: Omit<SiteCopyTransfer, "ticket" | "privateKey" | "expiresAt">): Promise<{ ticket: string; publicKey: string; expiresAt: number }>;
  /** Removes the ticket and its key and hands them over, once, to the session that asked. Another session gets null and
   * leaves the ticket in place. */
  take(ticket: string, session: string): SiteCopyTransfer | null;
  /** How many private keys are in memory. */
  size(): number;
}

export function createSiteCopyTransfers(): SiteCopyTransfers {
  const open = new Map<string, { transfer: SiteCopyTransfer; timer: ReturnType<typeof setTimeout> }>();
  const drop = (ticket: string) => {
    const entry = open.get(ticket);
    if (!entry) return null;
    clearTimeout(entry.timer);
    open.delete(ticket);
    return entry.transfer;
  };
  return {
    async issue(input) {
      const { kem } = await hpkeSuite();
      const pair = await kem.generateKeyPair();
      const publicKey = Buffer.from(await kem.serializePublicKey(pair.publicKey)).toString("base64url");
      while (open.size >= MAX_OPEN) drop(open.keys().next().value!);
      const ticket = randomUUID();
      const expiresAt = Date.now() + SITE_COPY_TICKET_MS;
      const timer = setTimeout(() => { drop(ticket); }, SITE_COPY_TICKET_MS);
      timer.unref?.();
      open.set(ticket, { transfer: { ...input, ticket, privateKey: pair.privateKey, expiresAt }, timer });
      return { ticket, publicKey, expiresAt };
    },
    take(ticket, session) {
      const transfer = open.get(ticket)?.transfer;
      if (!transfer || transfer.session !== session) return null;
      drop(ticket);
      return transfer.expiresAt > Date.now() ? transfer : null;
    },
    size: () => open.size,
  };
}

/** The JSON a sender sealed for this transfer, or null for anything else. It never says why, and never repeats a byte. */
export async function openSiteCopy(transfer: SiteCopyTransfer, encapsulatedKey: unknown, ciphertext: unknown): Promise<unknown> {
  const enc = decodeBase64URL(encapsulatedKey, 65);
  const sealed = decodeBase64URL(ciphertext);
  if (!enc || !sealed || sealed.length <= 16 || sealed.length > SITE_COPY_MAX_BYTES + 16) return null;
  let bytes: Uint8Array | undefined;
  try {
    bytes = new Uint8Array(await (await hpkeSuite()).open({ recipientKey: transfer.privateKey, enc, info: INFO }, sealed, siteCopyAAD(transfer)));
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    return null;
  } finally {
    bytes?.fill(0);
  }
}
