import type { SignInAllowList } from "./account-signin.ts";
import type { EmailScopesResolver, Scope } from "./sessions.ts";

const ADDRESS_MAX = 320;
export const PERSON_ADMIN_CODE_MAX_TTL_MS = 3_600_000;
const PERSON_CODE_MAX_TTL_MS = 24 * 3_600_000;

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

/** Security invariant: only an exact entry of the lists counts, at creation, while the code is open and at redemption.
 * An `@domain` entry names no one person. */
export function personScopes(email: string, lists: SignInAllowList): Scope[] | null {
  if (email.startsWith("@")) return null;
  if (lists.admins.includes(email)) return ["admin", "client"];
  if (lists.members.includes(email)) return ["client"];
  return null;
}

export type PersonPairingRefusal = Extract<PersonPairingCheck, { ok: false }>;

/** The code a pairing request opens. A request without `person` passes through as it is. */
export function personOpening<R extends { person?: unknown; scopes?: Scope[]; tokenTtlMs?: number }>(
  requested: R,
  context: Pick<PersonPairingInput, "lists" | "signedIn" | "unavailable">,
): { ok: true; opening: Omit<R, "person"> & { person?: string } } | PersonPairingRefusal {
  const { person, ...asked } = requested;
  if (person === undefined) return { ok: true, opening: asked };
  const checked = checkPersonPairing({ ...context, person, scopes: requested.scopes, tokenTtlMs: requested.tokenTtlMs });
  return checked.ok ? { ok: true, opening: { ...asked, scopes: checked.scopes, person: checked.email } } : checked;
}

export function personScopesSnapshot(lists: () => SignInAllowList): () => EmailScopesResolver {
  return () => {
    const membership = lists();
    return (email) => personScopes(email, membership);
  };
}

export function checkPersonPairing(input: PersonPairingInput): PersonPairingCheck {
  if (input.unavailable || input.tokenTtlMs !== undefined) {
    return refuse(403, "person_unavailable", "A sign-in code for one person is not available here.");
  }
  const raw = input.person;
  if (typeof raw !== "string" || raw.length > ADDRESS_MAX) return refuse(400, "person_invalid", "Enter the email address of the person.");
  const email = raw.trim().toLowerCase();
  if (!email.includes("@") || email.startsWith("@")) return refuse(400, "person_invalid", "Enter the email address of the person.");
  const allowed = personScopes(email, input.lists);
  if (!allowed) return refuse(403, "person_not_listed", "That address is not on the list of people. Invite the person first.");
  const asked = input.scopes?.length ? [...new Set(input.scopes)] : allowed;
  if (asked.some((scope) => !allowed.includes(scope))) return refuse(403, "person_scope", "That person does not have the access that the code asks for.");
  if (input.signedIn(email)) return refuse(409, "person_signed_in", "That person is signed in already.");
  return { ok: true, email, scopes: [...asked] };
}

/** An admin code lasts an hour at most, a member code a day. */
export function personCodeMaxTtl(scopes: readonly Scope[]): number {
  return scopes.includes("admin") ? PERSON_ADMIN_CODE_MAX_TTL_MS : PERSON_CODE_MAX_TTL_MS;
}

/** Security invariant: fail closed. A person code is in the result when the exact entries no longer give its address every
 * scope of the code, or when the snapshot is missing or throws. A code without a person is never in the result. */
export function unlistedPersonCodes<T extends { person?: string; scopes: readonly Scope[] }>(codes: readonly T[], snapshot?: () => EmailScopesResolver): T[] {
  const personCodes = codes.filter((code) => code.person !== undefined);
  if (!personCodes.length) return [];
  let resolve: EmailScopesResolver | undefined;
  try {
    resolve = snapshot?.();
  } catch {
    resolve = undefined;
  }
  return personCodes.filter((code) => {
    try {
      const allowed = resolve?.(code.person!);
      return !allowed || code.scopes.some((scope) => !allowed.includes(scope));
    } catch {
      return true;
    }
  });
}
