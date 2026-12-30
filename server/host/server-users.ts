// Who has signed in to this self-hosted server as a user, by person key, in <data>/server-users.json. A session ends and an
// address leaves the sign-in list, but a conversation that person wrote in stays, so the record does too.
// Security: a device paired with a code has no address and is never recorded. Nothing stored tells the owner's own phone
// from the device of somebody an admin gave a code to.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { allowedScopes, type SignInAllowList } from "../account-signin.ts";
import { writeFileAtomic } from "../atomic.ts";
import { peopleOnFile } from "../people-limit.ts";
import { personKey } from "../person-key.ts";
import type { SessionRegistry } from "../sessions.ts";

const KEY = /^p_[\w-]{22}$/;

export interface ServerUsersDeps {
  dataDir: string;
  lists(): SignInAllowList;
  sessions: Pick<SessionRegistry, "list" | "onSessionIssued">;
}

/** Whether a person has signed in here as a user, now or at any time before. */
export function createServerUsers(deps: ServerUsersDeps): (person: string) => boolean {
  const file = join(deps.dataDir, "server-users.json");
  const users = new Set<string>();
  try {
    const saved: unknown = Reflect.get(Object(JSON.parse(readFileSync(file, "utf8"))), "users");
    if (Array.isArray(saved)) for (const person of saved) if (typeof person === "string" && KEY.test(person)) users.add(person);
  } catch { /* nobody recorded yet */ }

  function add(emails: readonly string[]): void {
    const before = users.size;
    for (const email of emails) users.add(personKey({ id: "", email }));
    if (users.size === before) return;
    try {
      writeFileAtomic(file, `${JSON.stringify({ version: 1, users: [...users] }, null, 2)}\n`, { mode: 0o600 });
    } catch (error) {
      console.warn(`server users: could not save ${file}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const asUser = (session: { email?: string; scopes: readonly string[] }) =>
    session.email && !session.scopes.includes("admin") ? [session.email] : [];

  // An older version, or this one before it kept the record, let these people in. An admin's own address is no user's.
  const lists = deps.lists();
  add([...deps.sessions.list().flatMap(asUser), ...peopleOnFile(deps.dataDir).filter((email) => allowedScopes(email, lists)?.includes("admin") === false)]);
  deps.sessions.onSessionIssued((session) => add(asUser(session)));
  return (person) => users.has(person);
}
