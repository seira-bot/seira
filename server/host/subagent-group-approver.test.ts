import { expect, it } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import { createGroupApprover, type GroupApproverDeps } from "./subagent-group-approver.ts";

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

it("is any of the owner's devices where nobody else comes", () => {
  const alone = approver({ severalPeople: () => false });
  expect([session("phone", { admin: true }), HERE].map((auth) => alone(auth, group))).toEqual(["phone", "owner"]);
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
