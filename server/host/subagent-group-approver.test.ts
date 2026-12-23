import { expect, it } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import type { VisibleSet } from "../bot-visibility.ts";
import { personKey } from "../person-key.ts";
import { createGroupApprover, createGroupPeople, createGroupStanding, createOnlyGroups, type GroupApproverDeps, type GroupPeopleDeps, type GroupStandingDeps } from "./subagent-group-approver.ts";

const group = { id: "g", chat: { botId: "b", threadId: "t" } };
const session = (id: string, more: { admin?: true; token?: true } = {}) => ({
  kind: "session", via: "cookie", scopes: more.admin ? ["admin", "client"] : ["client"], session: { id, ...(more.token ? { token: true } : {}) },
}) as unknown as RequestAuth;
const HERE: RequestAuth = { kind: "loopback", scopes: ["admin", "client"] };
const approver = (over: Partial<GroupApproverDeps> = {}) => createGroupApprover({
  sees: () => true, cardRefusal: () => null, starter: () => "ada", severalPeople: () => true, personOf: (auth) => auth.session.id, ...over,
});

it("is the person who opened the chat, and no other, an admin included", () => {
  expect([session("ada"), session("bo"), session("bo", { admin: true }), HERE].map((auth) => approver()(auth, group))).toEqual(["ada", null, null, null]);
});

it("is an admin in a chat that nobody is known to have opened", () => {
  const unknown = approver({ starter: () => undefined });
  expect([session("ada"), session("bo", { admin: true }), HERE].map((auth) => unknown(auth, group))).toEqual([null, "bo", "owner"]);
});

it("is the owner on any of their devices where nobody else comes", () => {
  const alone = approver({ severalPeople: () => false });
  expect([session("phone", { admin: true }), HERE].map((auth) => alone(auth, group))).toEqual(["owner", "owner"]);
});

it("is never a script's token or a local service", () => {
  for (const severalPeople of [() => true, () => false]) {
    const either = approver({ severalPeople, starter: () => undefined });
    expect([session("ada", { admin: true, token: true }), { ...HERE, trust: "service" } as RequestAuth].map((auth) => either(auth, group))).toEqual([null, null]);
  }
});

it("is nobody who may not see the chat or answer its cards", () => {
  for (const refused of [{ sees: () => false }, { cardRefusal: () => "no" }]) expect(approver(refused)(session("ada"), group)).toBeNull();
});

const mail = (name: string) => `${name}@acme.test`;
const keyOf = (name: string) => personKey({ id: "", email: mail(name) });
const people = (over: Partial<GroupPeopleDeps> = {}) => createGroupPeople({ cloudHome: false, team: () => null, sessions: () => [], signIn: () => ({ admins: [], members: [] }), ...over });

it("is still here while a device or the sign-in list vouches for them", () => {
  const phone = { id: "phone", scopes: ["admin" as const, "client" as const] }, guest = { id: "x", email: mail("bo"), scopes: ["client" as const] };
  const now = people({ sessions: () => [phone, guest, { id: "script", scopes: ["admin"], token: true }], signIn: () => ({ admins: [mail("ada")], members: [mail("cy"), "@other.test"] }) });
  expect(["owner", personKey(phone), keyOf("ada")].map(now)).toEqual([{ kind: "all" }, { kind: "all" }, { kind: "all" }]);
  expect(["bo", "cy"].map(keyOf).map(now)).toEqual([{ kind: "member", email: mail("bo") }, { kind: "member", email: mail("cy") }]);
  expect([keyOf("dee"), personKey({ id: "script" }), personKey({ id: "gone" })].map(now)).toEqual([null, null, null]);
});

it("is on a Team Cloud only who is in the team, and on a personal Cloud only its owner", () => {
  const sessions = () => [{ id: "s", email: mail("tom"), scopes: ["admin" as const] }];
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
