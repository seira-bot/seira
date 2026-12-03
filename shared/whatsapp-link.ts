export type WhatsAppLinkMethod = "qr" | "code";

/** Seconds a QR code stays valid before the dialog shows a new one. */
export const WHATSAPP_QR_LIFETIME_S = 20;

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

/** Seconds left in the QR lifetime, never below 1 while the code is shown. */
export function qrSecondsLeft(shownAtMs: number, nowMs: number): number {
  const left = WHATSAPP_QR_LIFETIME_S - Math.floor((nowMs - shownAtMs) / 1000);
  return Math.min(WHATSAPP_QR_LIFETIME_S, Math.max(1, left));
}
