import type { SignInAllowList } from "./account-signin.ts";
import type { Scope } from "./sessions.ts";

const ADDRESS_MAX = 320;

export type PersonPairingCode = "person_invalid" | "person_not_listed" | "person_scope" | "person_signed_in" | "person_unavailable";

export type PersonPairingCheck =
  | { ok: true; email: string; scopes: Scope[] }
  | { ok: false; status: 400 | 403 | 409; code: PersonPairingCode; error: string };

export interface PersonPairingInput {
  person: unknown;
  /** The scopes the request names; none or an empty list means every scope the lists give the address. */
  scopes?: readonly Scope[];
  tokenTtlMs?: number;
  lists: SignInAllowList;
  signedIn(email: string): boolean;
  /** A Cloud home or a hosted workspace with portal membership keeps its people elsewhere. */
  unavailable: boolean;
}

const refuse = (status: 400 | 403 | 409, code: PersonPairingCode, error: string): PersonPairingCheck => ({ ok: false, status, code, error });

/** Only an exact entry of the lists counts: an `@domain` entry names no one person. */
function listedScopes(email: string, lists: SignInAllowList): Scope[] | null {
  if (lists.admins.includes(email)) return ["admin", "client"];
  if (lists.members.includes(email)) return ["client"];
  return null;
}

export function checkPersonPairing(input: PersonPairingInput): PersonPairingCheck {
  if (input.unavailable || input.tokenTtlMs !== undefined) {
    return refuse(403, "person_unavailable", "A sign-in code for one person is not available here.");
  }
  const raw = input.person;
  if (typeof raw !== "string" || raw.length > ADDRESS_MAX) return refuse(400, "person_invalid", "Enter the email address of the person.");
  const email = raw.trim().toLowerCase();
  if (!email.includes("@") || email.startsWith("@")) return refuse(400, "person_invalid", "Enter the email address of the person.");
  const allowed = listedScopes(email, input.lists);
  if (!allowed) return refuse(403, "person_not_listed", "That address is not on the list of people. Invite the person first.");
  const asked = input.scopes?.length ? [...new Set(input.scopes)] : allowed;
  if (asked.some((scope) => !allowed.includes(scope))) return refuse(403, "person_scope", "That person does not have the access that the code asks for.");
  if (input.signedIn(email)) return refuse(409, "person_signed_in", "That person is signed in already.");
  return { ok: true, email, scopes: [...asked] };
}
