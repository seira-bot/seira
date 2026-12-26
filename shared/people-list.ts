// Who can sign in to a server, for Settings → People and for a phone's read-only list. Both build it here, so both show
// the same people.
import type { JoinedPerson } from "./people-plan.ts";

export type PersonRole = "admin" | "member";

export interface SignInPerson {
  /** An address, or an `@domain` entry. */
  entry: string;
  role: PersonRole;
  isDomain: boolean;
  lastSeenAt: number | null;
  devices: number;
  /** The `@domain` entry that let this person in; set for people who joined without being listed. */
  via?: string;
}

export interface PersonSession {
  email?: string;
  lastSeenAt: number;
  scopes?: readonly string[];
}

/** A computer's own page lists people only while the computer is shared, and a Seira Cloud's page never does. */
export function placeListsPeople(place: { here: boolean; sharing?: boolean; cloud: boolean }): boolean {
  return place.here ? place.sharing === true : !place.cloud;
}

export function listedPeople(
  lists: { admins: readonly string[]; members: readonly string[] },
  sessions: readonly PersonSession[],
  joined: readonly JoinedPerson[] = [],
): SignInPerson[] {
  const people: SignInPerson[] = [];
  const seen = new Set<string>();
  const add = (entry: string, role: PersonRole) => {
    const key = entry.trim().toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    const devices = sessions.filter((session) => session.email?.toLowerCase() === key);
    people.push({
      entry: key,
      role,
      isDomain: key.startsWith("@"),
      lastSeenAt: devices.length ? Math.max(...devices.map((session) => session.lastSeenAt)) : null,
      devices: devices.length,
    });
  };
  for (const entry of lists.admins) add(entry, "admin");
  for (const entry of lists.members) add(entry, "member");
  for (const person of joined) {
    const key = person.email.trim().toLowerCase();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    people.push({ entry: key, role: person.role, isDomain: false, lastSeenAt: person.lastSeenAt, devices: person.devices, via: person.via });
  }
  return people;
}

/** Where the organization's Admin decides who comes in, the server knows only who signed in. */
export function signedInPeople(sessions: readonly PersonSession[]): SignInPerson[] {
  const byEmail = new Map<string, PersonSession[]>();
  for (const session of sessions) {
    const email = session.email?.trim().toLowerCase();
    if (email) byEmail.set(email, [...(byEmail.get(email) ?? []), session]);
  }
  return [...byEmail.entries()].map(([entry, devices]): SignInPerson => ({
    entry,
    role: devices.some((device) => device.scopes?.includes("admin")) ? "admin" : "member",
    isDomain: false,
    lastSeenAt: Math.max(...devices.map((device) => device.lastSeenAt)),
    devices: devices.length,
  })).sort((a, b) => (a.role === b.role ? a.entry.localeCompare(b.entry) : a.role === "admin" ? -1 : 1));
}
