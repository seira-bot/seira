import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { SignInAllowList } from "../account-signin.ts";
import { PEOPLE_FILE, REMOVED_FILE } from "../people-limit.ts";
import { personKey } from "../person-key.ts";
import type { PublicSession, SessionRecord } from "../sessions.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { createServerUsers } from "./server-users.ts";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await removeTempDir(dir); });

const key = (email: string) => personKey({ id: "", email });
const session = (id: string, scopes: PublicSession["scopes"], email?: string) => ({ id, scopes, ...(email ? { email } : {}) }) as PublicSession;

function server(state: { lists?: Partial<SignInAllowList>; sessions?: PublicSession[]; people?: string[]; removed?: string[] } = {}, dataDir = mkdtempSync(join(tmpdir(), "seira-server-users-"))) {
  dirs.push(dataDir);
  if (state.people) writeFileSync(join(dataDir, PEOPLE_FILE), JSON.stringify({ version: 1, people: state.people }));
  if (state.removed) writeFileSync(join(dataDir, REMOVED_FILE), JSON.stringify({ version: 1, people: state.removed }));
  let issued: Parameters<Parameters<typeof createServerUsers>[0]["sessions"]["onSessionIssued"]>[0] = () => {};
  const isUser = createServerUsers({
    dataDir, lists: () => ({ admins: [], members: [], ...state.lists }),
    sessions: { list: () => state.sessions ?? [], onSessionIssued: (listener) => { issued = listener; return () => {}; } },
  });
  return { dataDir, isUser, signIn: (record: PublicSession) => issued(record as unknown as SessionRecord) };
}

describe("who has signed in to a self-hosted server as a user", () => {
  it("knows the people an earlier version let in: a live session, a place on the list, and one an admin removed", () => {
    const { isUser } = server({
      lists: { admins: ["boss@corp.test"], members: ["@corp.test"] },
      sessions: [session("s1", ["client"], "Ana@corp.test"), session("s2", ["admin", "client"], "owner@corp.test")],
      people: ["ana@corp.test", "ben@corp.test", "boss@corp.test", "gone@else.test"], removed: ["cara@corp.test"],
    });
    expect(["ana@corp.test", "ben@corp.test", "cara@corp.test"].map((email) => isUser(key(email)))).toEqual([true, true, true]);
    // An admin's address, and one no list names now, are no proof of a user.
    expect(["owner@corp.test", "boss@corp.test", "gone@else.test"].map((email) => isUser(key(email)))).toEqual([false, false, false]);
  });

  it("never counts a device paired with a code: it may be the owner's own phone", () => {
    const { dataDir, isUser, signIn } = server({ sessions: [session("phone", ["client"]), session("computer", ["admin", "client"])] });
    signIn(session("new-phone", ["client"]));
    expect(["phone", "computer", "new-phone"].map((id) => isUser(personKey({ id })))).toEqual([false, false, false]);
    expect(existsSync(join(dataDir, "server-users.json"))).toBe(false);
  });

  it("keeps a user it saw sign in after the session, the place and the list entry are gone, by a key and not an address", () => {
    const first = server({ lists: { members: ["@corp.test"] } });
    first.signIn(session("s1", ["client"], "dan@corp.test"));
    first.signIn(session("s2", ["admin", "client"], "boss@corp.test"));
    const file = join(first.dataDir, "server-users.json");
    expect(readFileSync(file, "utf8")).not.toContain("dan@");
    if (process.platform !== "win32") expect(statSync(file).mode & 0o777).toBe(0o600);
    const { isUser } = server({}, first.dataDir);
    expect([isUser(key("dan@corp.test")), isUser(key("boss@corp.test"))]).toEqual([true, false]);
  });
});
