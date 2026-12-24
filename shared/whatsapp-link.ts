export type WhatsAppLinkMethod = "qr" | "code";

/**
 * Why a link ended without a number: the last code ran out, WhatsApp or this computer ended it, the phone is linked
 * here already, or a number that is linked again was scanned with another phone.
 */
export type WhatsAppLinkEnd = "expired" | "failed" | "already_linked" | "other_phone";

/**
 * One link of a number, as the person who started it sees it. `code` is a secret that links a device to their account:
 * the server gives it to that person only, and it is gone as soon as it runs out or the link ends.
 * - `waiting`: there is no code now. It is on its way, or the phone took it and WhatsApp is finishing.
 * - `ended`: `name` is the name of the number that has this phone already, when it has one.
 * - `linked`: `number` is the id of the new number. `phone` is missing until WhatsApp tells it.
 */
export type WhatsAppLinkView =
  | { phase: "waiting" }
  | { phase: "code"; method: WhatsAppLinkMethod; code: string; expiresInMs: number }
  | { phase: "linked"; number: string; phone?: string }
  | { phase: "ended"; reason: WhatsAppLinkEnd; name?: string };

/** What starts a link. `phone` is `+` and digits. `number` is the id of a number that is signed out, to link it again. */
export type WhatsAppLinkRequest = ({ method: "qr" } | { method: "code"; phone: string }) & { number?: string };

/** The answer to a start. `id` names this link in the later requests of the same person. */
export type WhatsAppLinkStarted = WhatsAppLinkView & { id: string };

const MIN_PHONE_DIGITS = 8;
const MAX_PHONE_DIGITS = 15;
const CODE_LENGTH = 8;

/** The phone number as `+` and digits, or null when it is too short, too long or has no country code. */
export function normalizeLinkPhone(input: string): string | null {
  const trimmed = input.trim();
  if (!trimmed.startsWith("+")) return null;
  if (/[^\d\s().-]/.test(trimmed.slice(1))) return null;
  const digits = trimmed.replace(/\D/g, "");
  if (digits.length < MIN_PHONE_DIGITS || digits.length > MAX_PHONE_DIGITS || digits.startsWith("0")) return null;
  return `+${digits}`;
}

/** A pairing code in the form WhatsApp shows it: two groups of four. Null when the text is not eight letters or digits. */
export function formatLinkCode(raw: string): string | null {
  const clean = raw.replace(/[\s-]/g, "").toUpperCase();
  return /^[A-Z0-9]+$/.test(clean) && clean.length === CODE_LENGTH ? `${clean.slice(0, 4)}-${clean.slice(4)}` : null;
}

/** What a screen reader says for a code: each character alone, so "K7QD-2PXM" is not read as a word. */
export const spokenLinkCode = (code: string): string => code.replace("-", ", ").replace(/[A-Z0-9]/g, "$& ").trim();

/** Whole seconds until a code runs out, never below 1 while the code is shown. */
export const linkSecondsLeft = (expiresAtMs: number, nowMs: number): number => Math.max(1, Math.ceil((expiresAtMs - nowMs) / 1000));
