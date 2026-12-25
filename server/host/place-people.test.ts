import { describe, expect, it } from "vitest";

import { personKey } from "../person-key.ts";
import type { RequestAuth } from "../request-auth.ts";
import type { SessionRecord } from "../sessions.ts";
import type { Message } from "../store.ts";
import { createPlacePeople, PLACE_OWNER, type PlacePeopleDeps } from "./place-people.ts";

type Session = Pick<SessionRecord, "id" | "scopes"> & { email?: string; token?: true };
const LOOPBACK = { kind: "loopback", scopes: ["admin", "client"] } as unknown as RequestAuth;
const SERVICE = { kind: "loopback", trust: "service", scopes: ["client"] } as unknown as RequestAuth;
const signedIn = (session: Session) => ({ kind: "session", session, via: "bearer", scopes: session.scopes }) as unknown as RequestAuth;
const line = (id?: string) => (id ? { sender: { id, name: "Someone" } } : {}) as Pick<Message, "sender">;
const byMail = (email: string) => personKey({ id: "", email });

function people(sessions: Session[] = [], facts: Partial<PlacePeopleDeps> & { sees?: (auth: RequestAuth) => boolean } = {}) {
  return createPlacePeople({
    cloud: false, hosted: false, shared: () => false, admins: () => [], cloudOwner: (person) => person === "cloud-owner",
    sessions: { list: () => sessions, record: (id: string) => sessions.find((one) => one.id === id) ?? null } as unknown as PlacePeopleDeps["sessions"],
    visible: (auth) => ({ bot: () => true, thread: () => facts.sees?.(auth) ?? true }), ...facts,
  });
}

const phone: Session = { id: "phone", scopes: ["admin", "client"] };
const guest: Session = { id: "guest", scopes: ["client"] };

describe("who a person is off a team", () => {
  it("is one owner on their own computer, from the app or a phone they paired", () => {
    const place = people([phone, guest]);
    expect([place.of(LOOPBACK), place.of(signedIn(phone)), place.reading().ofLine(line()), place.reading().ofLine(line(personKey(phone)))]).toEqual(Array(4).fill(PLACE_OWNER));
    expect(place.of(signedIn(guest))).toBe(personKey(guest));
    expect(place.reading().ofLine(line(personKey(guest)))).toBe(personKey(guest));
    expect(place.of(SERVICE)).toBeNull();
  });

  it("keeps two admins, and a script's token, apart from the owner", () => {
    const ada: Session = { id: "a", email: "ada@example.com", scopes: ["admin", "client"] }, ben: Session = { id: "b", email: "ben@example.com", scopes: ["admin", "client"] };
    const two = people([ada, ben, phone], { admins: () => ["ada@example.com", "ben@example.com"] });
    expect([ada, ben, phone].map((one) => two.of(signedIn(one)))).toEqual([personKey(ada), personKey(ben), personKey(phone)]);
    const one = people([ada], { admins: () => ["ada@example.com"], shared: () => true });
    expect(one.of(signedIn(ada))).toBe(PLACE_OWNER);
    expect(one.reading().ofLine(line(byMail("ada@example.com")))).toBe(PLACE_OWNER);
    expect(one.of(signedIn(ben))).toBe(personKey(ben));
    expect(people().of(signedIn({ ...phone, token: true }))).toBe(personKey(phone));
    expect(people([], { shared: () => true }).of(signedIn(ada))).toBe(personKey(ada));
  });

  it("is the owner's session on their Cloud, never a process on the machine", () => {
    const cloud = people([phone, guest], { cloud: true });
    expect(cloud.of(signedIn(phone))).toBe(PLACE_OWNER);
    expect(cloud.of(signedIn(guest))).toBe(personKey(guest));
    expect(cloud.of(LOOPBACK)).toBeNull();
    expect(cloud.reading().ofLine(line())).toBeNull();
    expect(cloud.reading().ofLine(line("cloud-owner"))).toBe(PLACE_OWNER);
  });

  it("is each their own person in a hosted workspace", () => {
    const hosted = people([phone], { hosted: true });
    expect(hosted.of(signedIn(phone))).toBe(personKey(phone));
    expect(hosted.of(LOOPBACK)).toBeNull();
  });
});

it("reads the sessions once for a reply, however many lines and people it asks about", () => {
  const sessions = Array.from({ length: 20 }, (_, index): Session => ({ id: `s${index}`, scopes: ["client"] }));
  let lists = 0, records = 0;
  const place = people([], { sessions: {
    list: () => { lists += 1; return sessions; },
    record: (id: string) => { records += 1; return sessions.find((one) => one.id === id) ?? null; },
  } as unknown as PlacePeopleDeps["sessions"] });
  const now = place.reading();
  for (let index = 0; index < 500; index += 1) now.ofLine(line(personKey(sessions[index % 20]!)));
  for (const one of sessions) expect(now.view(personKey(one))).not.toBeNull();
  expect([lists, records]).toEqual([1, 20]);
  place.reading().view(personKey(sessions[0]!));
  expect(lists).toBe(2);
});

describe("what they may see now", () => {
  it("is what a live session of theirs sees, and nothing once they have none", () => {
    const sessions = [guest];
    const place = people(sessions, { sees: () => false });
    expect(place.reading().view(personKey(guest))?.thread("room")).toBe(false);
    expect(people(sessions).reading().view(personKey(guest))?.thread("room")).toBe(true);
    sessions.length = 0;
    expect(place.reading().view(personKey(guest))).toBeNull();
    expect(place.reading().view(PLACE_OWNER)?.thread("room")).toBe(true);
  });
});
