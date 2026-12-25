// Transfers of sign-ins from the owner's own computer. Security: each has a key pair of its own, and the private key lives
// only in this map, until the ticket is used or five minutes pass. It is never written or logged. What stays of an ended
// transfer is its session and the answer it got, which has no field for a cookie or a site.
import { randomUUID } from "node:crypto";

import { siteCopyAAD, SITE_COPY_INFO, SITE_COPY_MAX_BYTES, type SiteCopyBinding, type SiteCopyChange, type SiteCopyCode, type SiteCopySeen } from "../../shared/site-copy-envelope.ts";
import { decodeBase64URL, hpkeSuite } from "../hpke.ts";
import type { BrowserEngineKind } from "./config.ts";

export const SITE_COPY_TICKET_MS = 5 * 60 * 1000;
const MAX_OPEN = 20;
const MAX_ENDED = 100;
const INFO = new TextEncoder().encode(SITE_COPY_INFO);

export interface SiteCopyTransfer extends SiteCopyBinding {
  /** The browser session the target used when the ticket was made. */
  browserSession: string;
  /** The engine that kept its sign-ins then. */
  engine: BrowserEngineKind;
  /** What the person agreed to, as their app sent it. */
  seen: SiteCopySeen;
  privateKey: CryptoKey;
  expiresAt: number;
}

/** How a copy ended. Security: it is kept and repeated, so it holds counts and fixed words only. */
export interface SiteCopyAnswer {
  status: number;
  body: { imported: { sites: number; cookies: number }; skipped: number } | { error: string; code?: SiteCopyCode; changed?: SiteCopyChange[] };
}

export type SiteCopyClaim =
  /** The first use. Its key is gone from memory; `end` gives every later use of the ticket this answer. */
  | { state: "open"; transfer: SiteCopyTransfer; end(answer: SiteCopyAnswer): void }
  /** Used before, perhaps still running. */
  | { state: "used"; answer: Promise<SiteCopyAnswer> }
  /** Never used, so nothing was copied with it. */
  | { state: "expired" }
  /** Another session's, forgotten or never made here: it says nothing about whether a copy ran. */
  | { state: "unknown" };

export interface SiteCopyTransfers {
  issue(input: Omit<SiteCopyTransfer, "ticket" | "privateKey" | "expiresAt">): Promise<{ ticket: string; publicKey: string; expiresAt: number }>;
  /** Hands an open ticket over, once, to the session that asked for it. Another session leaves the ticket in place. */
  take(ticket: string, session: string): SiteCopyClaim;
  /** How many private keys are in memory. */
  size(): number;
  /** How many ended transfers are remembered. */
  ended(): number;
}

export function createSiteCopyTransfers(): SiteCopyTransfers {
  type Timer = ReturnType<typeof setTimeout>;
  const open = new Map<string, { transfer: SiteCopyTransfer; timer: Timer }>();
  /** `answer`: null for a ticket that ran out unused. */
  const ended = new Map<string, { session: string; answer: Promise<SiteCopyAnswer> | null; until: number; timer: Timer }>();
  const later = (run: () => void, ms: number): Timer => {
    const timer = setTimeout(run, ms);
    timer.unref?.();
    return timer;
  };
  const forget = (ticket: string) => {
    clearTimeout(ended.get(ticket)?.timer);
    ended.delete(ticket);
  };
  const finish = (ticket: string, answer: Promise<SiteCopyAnswer> | null, until: number) => {
    const entry = open.get(ticket);
    if (!entry) return;
    clearTimeout(entry.timer);
    open.delete(ticket);
    while (ended.size >= MAX_ENDED) forget(ended.keys().next().value!);
    ended.set(ticket, { session: entry.transfer.session, answer, until, timer: later(() => forget(ticket), Math.max(0, until - Date.now())) });
  };
  const expire = (ticket: string) => finish(ticket, null, Date.now() + SITE_COPY_TICKET_MS);
  return {
    async issue(input) {
      const { kem } = await hpkeSuite();
      const pair = await kem.generateKeyPair();
      const publicKey = Buffer.from(await kem.serializePublicKey(pair.publicKey)).toString("base64url");
      while (open.size >= MAX_OPEN) expire(open.keys().next().value!);
      const ticket = randomUUID();
      const expiresAt = Date.now() + SITE_COPY_TICKET_MS;
      open.set(ticket, { transfer: { ...input, ticket, privateKey: pair.privateKey, expiresAt }, timer: later(() => expire(ticket), SITE_COPY_TICKET_MS) });
      return { ticket, publicKey, expiresAt };
    },
    take(ticket, session) {
      const transfer = open.get(ticket)?.transfer;
      if (transfer?.session === session && transfer.expiresAt > Date.now()) {
        const { promise, resolve } = Promise.withResolvers<SiteCopyAnswer>();
        finish(ticket, promise, transfer.expiresAt);
        return { state: "open", transfer, end: resolve };
      }
      if (transfer?.session === session) expire(ticket);
      const past = ended.get(ticket);
      if (!past || past.session !== session || past.until <= Date.now()) return { state: "unknown" };
      return past.answer ? { state: "used", answer: past.answer } : { state: "expired" };
    },
    size: () => open.size,
    ended: () => ended.size,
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
