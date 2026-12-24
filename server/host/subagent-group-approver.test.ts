import { describe, expect, it } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import { personKey } from "../person-key.ts";
import type { PublicSession } from "../sessions.ts";
import { LOCAL_APPROVER } from "../subagent-groups/store.ts";
import { createGroupApprover, createGroupChatOwner, createGroupPayer, createGroupPeople, createGroupPerson, createGroupStanding, createGroupStopper, createOnlyGroups, groupKeysOf, type GroupApproverDeps, type GroupPeopleDeps, type GroupPersonDeps, type GroupStandingDeps } from "./subagent-group-approver.ts";

const group = { id: "g", chat: { botId: "b", threadId: "t" } };
const session = (id: string, more: { admin?: true; token?: true } = {}) => ({
  kind: "session", via: "cookie", scopes: more.admin ? ["admin", "client"] : ["client"], session: { id, ...(more.token ? { token: true } : {}) },
}) as unknown as RequestAuth;
const HERE: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const approver = (over: Partial<GroupApproverDeps> = {}) => createGroupApprover({
  sees: () => true, cardRefusal: () => null, chatOwner: () => "ada", ownServer: () => null, live: () => true, personOf: (auth) => auth.session.id, ...over,
});

it("is the person who opened the chat, and no other, an admin included", () => {
  expect([session("ada"), session("bo"), session("bo", { admin: true }), HERE].map((auth) => approver()(auth, group))).toEqual(["ada", null, null, null]);
});

it("is whoever approved it, or an admin, who may stop it, and nobody who does not see the chat", () => {
  const people = [session("ada"), session("bo"), session("cy", { admin: true }), session("ada", { token: true }), { kind: "loopback", scopes: ["admin"], trust: "service" } as RequestAuth];
  const may = (approvedBy?: string, over: Partial<GroupApproverDeps> = {}) => {
    const stopper = createGroupStopper({ sees: () => true, cardRefusal: () => null, chatOwner: () => "ada", ownServer: () => null, live: () => true, personOf: (auth) => auth.session.id, ...over });
    return people.map((auth) => stopper(auth, { ...group, ...(approvedBy ? { approvedBy } : {}) }));
  };
  expect(may("bo"), "it runs on Bo's approval").toEqual([false, true, true, false, false]);
  expect(may(), "it waits for Ada").toEqual([true, false, true, false, false]);
  expect(may("bo", { sees: () => false })).toEqual(people.map(() => false));
  expect(may("bo", { live: () => false })).toEqual(people.map(() => false));
});

it("is an admin in a chat that nobody is known to have opened", () => {
  const unknown = approver({ chatOwner: () => undefined });
  expect([session("ada"), session("bo", { admin: true }), HERE].map((auth) => unknown(auth, group))).toEqual([null, "bo", "owner"]);
});

it("is the owner on any of their full-access devices on a server of their own, in the chats of whoever no longer comes too", () => {
  const phone = { id: "phone", scopes: ["admin", "client"] }, tablet = { id: "tablet", scopes: ["client"] };
  const starters: Record<string, string | undefined> = { phone: personKey(phone), tablet: personKey(tablet), gone: personKey({ id: "gone" }), mail: personKey({ id: "", email: "ada@acme.test" }), here: "owner" };
  const chats = (ownServer: GroupPersonDeps["ownServer"]) => {
    const owner = createGroupChatOwner({ ownServer, starter: (threadId) => starters[threadId], sessions: () => [phone, tablet] as PublicSession[], known: (person) => person === starters.tablet });
    return ["phone", "tablet", "gone", "mail", "here", "nobody"].map(owner);
  };
  expect(chats(() => ({ admin: "ada@acme.test" }))).toEqual(["owner", starters.tablet, "owner", "owner", "owner", "owner"]);
  expect(chats(() => null)).toEqual([...["phone", "tablet", "gone", "mail"].map((name) => starters[name]), "owner", undefined]);
});

it("is one person on every full-access device of a server of their own, and only there", () => {
  const key = (auth: RequestAuth, over: Partial<GroupPersonDeps> = {}) => createGroupPerson({ ownServer: () => ({ admin: "ada@acme.test" }), live: () => true, personOf: ({ session: { id } }) => id, ...over })(auth);
  const signedIn = (email: string) => { const auth = session(email, { admin: true }); if (auth.kind === "session") auth.session.email = email; return auth; };
  expect([session("phone", { admin: true }), signedIn("ada@acme.test"), HERE].map((auth) => key(auth))).toEqual(["owner", "owner", "owner"]);
  expect([session("tablet"), signedIn("bo@acme.test")].map((auth) => key(auth))).toEqual(["tablet", "bo@acme.test"]);
  expect([session("phone", { admin: true }), signedIn("ada@acme.test"), HERE].map((auth) => key(auth, { ownServer: () => null }))).toEqual(["phone", "ada@acme.test", "owner"]);
  expect(key(session("phone", { admin: true }), { live: () => false }), "a session that ended").toBeNull();
});

describe("the payer", () => {
  const phone = { id: "phone", label: "Phone", scopes: ["admin", "client"], lastSeenAt: 9 }, tablet = { id: "tablet", label: "Tablet", scopes: ["client"], lastSeenAt: 1 };
  const laptop = { ...phone, id: "laptop", label: "Laptop", email: "ada@acme.test", lastSeenAt: 2 }, desk = { ...laptop, id: "desk", label: "Desk", lastSeenAt: 5 };
  const bo = { ...tablet, id: "bo", label: "Bo’s phone", email: "bo@acme.test" };
  const sees = (sessions: object[], over: Partial<Parameters<typeof createGroupPayer>[0]> = {}) => {
    const deps = { ownServer: () => null, live: () => true, personOf: ({ session: one }) => personKey(one), team: () => null, sessions: () => sessions as PublicSession[], signIn: () => ({ admins: [], members: [] }), ...over } satisfies Parameters<typeof createGroupPayer>[0];
    const payer = createGroupPayer(deps), key = createGroupPerson(deps);
    /** What a task that this device approves is counted for. */
    return { payer, approvedOn: (one: { scopes: string[] }) => payer(key({ kind: "session", via: "bearer", scopes: one.scopes, session: one } as unknown as RequestAuth)!) };
  };

  it("is the person of the device that approved, named as a turn of theirs is", () => {
    const { approvedOn, payer } = sees([phone, tablet, laptop, desk, bo]);
    expect([phone, tablet, bo].map(approvedOn)).toEqual([{ kind: "user", label: "Phone" }, { kind: "user", label: "Tablet" }, { kind: "user", email: "bo@acme.test", label: "Bo’s phone" }]);
    expect([laptop, desk].map(approvedOn), "one person on two devices").toEqual(Array(2).fill({ kind: "user", email: "ada@acme.test", label: "Desk" }));
    expect(payer("p_gone"), "somebody unknown is a person, never the owner").toEqual({ kind: "user" });
  });

  it("is only the owner on a server of one person's own, whose key says nothing of the device", () => {
    const { approvedOn, payer } = sees([phone, tablet, laptop], { ownServer: () => ({ admin: "ada@acme.test" }) });
    expect([phone, laptop, tablet].map(approvedOn)).toEqual([{ kind: "owner" }, { kind: "owner" }, { kind: "user", label: "Tablet" }]);
    expect(payer(LOCAL_APPROVER)).toEqual({ kind: "owner" });
  });

  it("is the owner of a personal Cloud on any of their devices, and still the owner without one", () => {
    const cloud = { cloudOwner: "p_owner", personOf: ({ scopes, session: one }: { scopes: readonly string[]; session: { id: string; email?: string } }) => (scopes.includes("admin") ? "p_owner" : personKey(one)) };
    expect(sees([phone, tablet], cloud).approvedOn(phone)).toEqual({ kind: "user", label: "Phone" });
    expect(sees([phone, desk, laptop], cloud).approvedOn(phone), "the address first, then the device in use").toEqual({ kind: "user", email: "ada@acme.test", label: "Desk" });
    expect(sees([tablet], cloud).payer("p_owner")).toEqual({ kind: "owner" });
  });

  it("is still named after a sign-out, by the team or the sign-in list", () => {
    const lists = { signIn: () => ({ admins: ["@acme.test"], members: ["bo@acme.test"] }) }, team = { team: () => [{ email: "bo@acme.test", role: "member" }] };
    for (const over of [lists, team]) expect(sees([], over).payer(personKey(bo))).toEqual({ kind: "user", email: "bo@acme.test" });
  });

  it("is never named after a script's token", () => {
    const script = { ...phone, token: true };
    expect(sees([script]).payer(personKey(script))).toEqual({ kind: "user" });
  });
});

it("has keys that stand for someone else once the server gets other people, or another admin", () => {
  const all = [null, { admin: null }, { admin: "ada@acme.test" }, { admin: "bo@acme.test" }].map(groupKeysOf);
  expect(new Set(all).size).toBe(4);
  expect(all.join()).not.toContain("@");
});

it("is never a script's token or a local service", () => {
  for (const ownServer of [() => null, () => ({ admin: null })]) {
    const either = approver({ ownServer, chatOwner: () => undefined });
    expect([session("ada", { admin: true, token: true }), { ...HERE, trust: "service" } as RequestAuth].map((auth) => either(auth, group))).toEqual([null, null]);
  }
});

it("is nobody who may not see the chat or answer its cards", () => {
  for (const refused of [{ sees: () => false }, { cardRefusal: () => "no" }]) expect(approver(refused)(session("ada"), group)).toBeNull();
});

const mail = (name: string) => `${name}@acme.test`;
const keyOf = (name: string) => personKey({ id: "", email: mail(name) });
const people = (over: Partial<GroupPeopleDeps> = {}) => createGroupPeople({ ownServer: () => null, cloudHome: false, team: () => null, sessions: () => [], signIn: () => ({ admins: [], members: [] }), ...over });

it("is still here while a device or the sign-in list vouches for them", () => {
  const phone = { id: "phone", scopes: ["admin" as const, "client" as const] }, guest = { id: "x", email: mail("bo"), scopes: ["client" as const] };
  const now = people({ sessions: () => [phone, guest, { id: "script", scopes: ["admin"], token: true }] as PublicSession[], signIn: () => ({ admins: [mail("ada")], members: [mail("cy"), "@other.test"] }) });
  expect(["owner", personKey(phone), keyOf("ada")].map(now)).toEqual([{ kind: "all" }, { kind: "all" }, { kind: "all" }]);
  expect(["bo", "cy"].map(keyOf).map(now)).toEqual([{ kind: "member", email: mail("bo") }, { kind: "member", email: mail("cy") }]);
  expect([keyOf("dee"), personKey({ id: "script" }), personKey({ id: "gone" })].map(now)).toEqual([null, null, null]);
});

it("has no key next to the owner's for a device that counts as the owner", () => {
  const phone = { id: "phone", scopes: ["admin", "client"] }, tablet = { id: "tablet", scopes: ["client"] };
  const now = people({ ownServer: () => ({ admin: mail("ada") }), sessions: () => [phone, tablet] as PublicSession[], signIn: () => ({ admins: [mail("ada")], members: [] }) });
  expect(["owner", personKey(phone), keyOf("ada"), personKey(tablet)].map(now)).toEqual([{ kind: "all" }, null, null, { kind: "member" }]);
});

it("is on a Team Cloud only who is in the team, and on a personal Cloud only its owner", () => {
  const sessions = () => [{ id: "s", email: mail("tom"), scopes: ["admin"] }] as PublicSession[];
  const team = people({ cloudHome: true, sessions, team: () => [{ email: mail("ada"), role: "admin" }, { email: mail("bo"), role: "member" }] });
  expect(["ada", "bo", "tom"].map(keyOf).map(team)).toEqual([{ kind: "all", email: mail("ada") }, { kind: "member", email: mail("bo") }, null]);
  const personal = people({ cloudHome: true, sessions, cloudOwner: "p_owner" });
  expect(["p_owner", keyOf("tom"), "owner"].map(personal)).toEqual([{ kind: "all" }, null, null]);
  expect(team("owner")).toBeNull();
});

it("may do in the chat what its level and its people allow now", () => {
  const visible = (over: object) => (() => ({ member: true, leveled: true, thread: () => true, level: () => "chat", ...over })) as unknown as (viewer: unknown) => VisibleSet;
  const standing = (over: Partial<GroupStandingDeps> = {}) => createGroupStanding({
    person: () => ({ kind: "member" }), visible: visible({}), store: { projectBotForTask: () => ({}), taskByThread: () => ({}) } as unknown as GroupStandingDeps["store"],
    level: () => "auto", withoutShell: () => false, policy: {}, ...over,
  })(group.chat, "ada");
  expect(standing()).toEqual({ approvalMode: "auto", mayWrite: true });
  expect(standing({ withoutShell: () => true })).toMatchObject({ mayWrite: false });
  const gone = { projectBotForTask: () => ({}), taskByThread: () => null } as unknown as GroupStandingDeps["store"];
  for (const refused of [{ person: () => null }, { visible: visible({ thread: () => false }) }, { visible: visible({ level: () => "view" }) }, { store: gone }]) expect(standing(refused)).toBeNull();
});

it("counts a turn, a hand-off, a live goal or an automation next to a group as work that runs", () => {
  const running = new Set<number>();
  const only = createOnlyGroups({ bot: (threadId) => (threadId === "t" ? "b" : undefined), works: [0, 1, 2, 3].map((kind) => () => running.has(kind)), approversIn: () => ["ada"] });
  expect([only("t"), only("room")]).toEqual([["ada"], []]);
  for (const kind of [0, 1, 2, 3]) { running.add(kind); expect(only("t")).toEqual([]); running.delete(kind); }
});
