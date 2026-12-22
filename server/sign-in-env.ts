// Who may sign in with an emailed code can come from the environment (SEIRA_SIGNIN_EMAILS for admins,
// SEIRA_SIGNIN_MEMBER_EMAILS for members) instead of Settings. A list the environment names wins while the server runs.
// A variable that is set but names nobody leaves Settings in charge: Compose files pass `${SEIRA_SIGNIN_EMAILS:-}`, which
// is an empty string, not an absent variable, whenever .env does not set it.

import type { JsonObject } from "./schema.ts";

export const SIGN_IN_ENV = { admins: "SEIRA_SIGNIN_EMAILS", members: "SEIRA_SIGNIN_MEMBER_EMAILS" } as const;

export type SignInList = keyof typeof SIGN_IN_ENV;

export function splitEmails(value: string): string[] {
  return value.split(/[,\s]+/).map((entry) => entry.trim().toLowerCase()).filter(Boolean);
}

/** The lists the environment decides: only those whose variable names at least one address. */
export function signInFromEnv(env: NodeJS.ProcessEnv = process.env): Partial<Record<SignInList, string[]>> {
  const lists: Partial<Record<SignInList, string[]>> = {};
  for (const list of ["admins", "members"] as const) {
    const named = splitEmails(env[SIGN_IN_ENV[list]] ?? "");
    if (named.length) lists[list] = named;
  }
  return lists;
}

/** Why a Settings change to the sign-in lists cannot take effect, or null. A list sent as the environment has it is
 * no change (Settings sends both lists whenever it changes one). */
export function signInEnvRefusal(asked: Partial<Record<SignInList, string[]>> | undefined, env: NodeJS.ProcessEnv = process.env): string | null {
  if (!asked) return null;
  const pinned = signInFromEnv(env);
  const same = (a: string[], b: string[]) => [...new Set(a)].sort().join(",") === [...new Set(b)].sort().join(",");
  for (const list of ["admins", "members"] as const) {
    const wanted = asked[list];
    const fixed = pinned[list];
    if (wanted === undefined || fixed === undefined || same(splitEmails(wanted.join(",")), fixed)) continue;
    const name = SIGN_IN_ENV[list];
    return `${name} is set where this server starts (its .env), and it decides who may sign in ${list === "admins" ? "as an admin" : "as a member"}, so this change would not take effect. Change ${name} there, or remove it to manage this list here.`;
  }
  return null;
}

/** A save of the lists replaces them and keeps the switch and the trusted users still on the users list (the
 * environment's, when it names one); a save of the switch or the trusted users alone keeps the lists. */
export function mergeSignInPatch(stored: JsonObject, patch: { admins?: string[]; members?: string[]; trusted?: string[]; mailThroughSeira?: boolean }, env: NodeJS.ProcessEnv = process.env): JsonObject {
  const { mailThroughSeira, trusted, ...lists } = patch;
  const listsSent = lists.admins !== undefined || lists.members !== undefined;
  const next: JsonObject = listsSent ? { ...lists } : { ...stored };
  if (mailThroughSeira !== undefined) next.mailThroughSeira = mailThroughSeira;
  else if (listsSent && stored.mailThroughSeira !== undefined) next.mailThroughSeira = stored.mailThroughSeira;
  const kept = trusted ?? (Array.isArray(stored.trusted) ? stored.trusted.filter((entry): entry is string => typeof entry === "string") : undefined);
  if (kept !== undefined) {
    const members = signInFromEnv(env).members ?? (Array.isArray(next.members) ? next.members.filter((entry): entry is string => typeof entry === "string") : []);
    next.trusted = trustedUsers({ members, trusted: kept });
  }
  return next;
}

/** Security invariant: trust is only ever for an exact address on the users list, never a whole @domain and never an
 * address taken off the list, so a person removed and added again comes back untrusted. */
export function trustedUsers(signIn: { members?: readonly string[]; trusted?: readonly string[] } | undefined): string[] {
  const members = new Set(splitEmails((signIn?.members ?? []).join(",")).filter((entry) => !entry.startsWith("@")));
  return [...new Set(splitEmails((signIn?.trusted ?? []).join(",")))].filter((entry) => members.has(entry));
}

/** Security invariant: the saved trust, kept to the users the server lets in at start, or null when it already is. Run
 * at start, so an address taken out of SEIRA_SIGNIN_MEMBER_EMAILS and later put back comes back untrusted. */
export function staleTrustPruned(signIn: { members?: readonly string[]; trusted?: readonly string[] } | undefined): string[] | null {
  const saved = signIn?.trusted ?? [];
  const kept = trustedUsers(signIn);
  return saved.length === kept.length ? null : kept;
}
