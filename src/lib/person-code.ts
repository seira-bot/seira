import { api } from "@/state/api";
import { clockOptions } from "./clock-time";
import { intlLocale } from "./i18n";
import { readMembership } from "./membership";

export interface PersonCodeOffer {
  id: string;
  code: string;
  expiresAt: number;
  url: string | null;
  inviteUrl: string | null;
  hint: string | null;
  person: string;
}

export type PersonRole = "admin" | "member";

/** Older servers ignore `person` and mint a plain code; such a code is cancelled and never shown. */
export async function requestPersonCode(entry: string, role: PersonRole): Promise<PersonCodeOffer> {
  const scopes = role === "admin" ? ["admin", "client"] : ["client"];
  const offer: PersonCodeOffer = await api("/api/auth/pairing", { method: "POST", body: JSON.stringify({ person: entry, scopes }) });
  if (typeof offer?.person === "string" && offer.person.trim().toLowerCase() === entry.trim().toLowerCase()) return offer;
  if (typeof offer?.id === "string" && offer.id) await api(`/api/auth/pairing/${encodeURIComponent(offer.id)}`, { method: "DELETE" }).catch(() => {});
  throw Object.assign(new Error("person mismatch"), { body: { code: "person_mismatch" } });
}

export async function serverSupportsPersonCodes(): Promise<boolean> {
  try {
    const answer = await api("/api/auth/pairing");
    return answer?.personCodes === true;
  } catch {
    return false;
  }
}

export function personCodeErrorKey(error: unknown): "personCode.signedIn" | "personCode.notListed" | "personCode.failed" {
  const body = typeof error === "object" && error !== null ? (error as { body?: unknown }).body : undefined;
  const code = typeof body === "object" && body !== null ? (body as { code?: unknown }).code : undefined;
  if (code === "person_signed_in") return "personCode.signedIn";
  if (code === "person_not_listed") return "personCode.notListed";
  return "personCode.failed";
}

/** True on a server that manages its own people and gives its own sign-in codes. `config` is the answer of the config call. */
export function serverGivesPersonCodes(config: unknown): boolean {
  if (config && typeof config === "object" && (config as { cloudHome?: unknown }).cloudHome === true) return false;
  const membership = readMembership(config);
  return membership.authority === "local" && membership.pairingCodes;
}

/** True for a listed address with no device. */
export function personNeedsCode(person: { isDomain: boolean; via?: string; devices: number }): boolean {
  return !person.isDomain && !person.via && person.devices === 0;
}

/** A code lasts up to a day: a clock time today, or a weekday and a clock time after today. */
export function codeEndTime(expiresAt: number, now = Date.now()): string {
  const end = new Date(expiresAt), locale = intlLocale();
  const sameDay = end.toDateString() === new Date(now).toDateString();
  return new Intl.DateTimeFormat(locale, sameDay ? clockOptions(locale) : { weekday: "short", ...clockOptions(locale) }).format(end);
}
