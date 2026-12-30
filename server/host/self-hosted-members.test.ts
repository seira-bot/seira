import { describe, expect, it } from "vitest";
import { createSelfHostedMembers, type SelfHostedMemberDeps } from "./self-hosted-members.ts";

function members(over: Partial<SelfHostedMemberDeps> = {}, starters: Record<string, string> = {}, writers: Record<string, string[]> = {}) {
  return createSelfHostedMembers({
    selfHosted: true,
    shared: () => true,
    admins: () => new Set(["owner"]),
    trusted: () => new Set(),
    signedInAsUser: (person) => ["ana", "ben"].includes(person),
    starter: (threadId) => starters[threadId],
    writers: (threadId) => writers[threadId] ?? [],
    ...over,
  });
}

describe("members on a self-hosted server", () => {
  it("confines a conversation a member opened, and one a member wrote in", () => {
    const m = members({}, { a: "ana", b: "owner" }, { b: ["owner", "ana", "owner"] });
    expect(m.driven("a")).toBe(true);
    expect(m.driven("b")).toBe(true);
  });

  it("confines a member's first line in the owner's conversation before it is written there", () => {
    const m = members();
    expect(m.sends("ana")).toBe(true);
    expect(m.sends("owner")).toBe(false);
    expect(m.sends(undefined)).toBe(false);
    expect(members({ shared: () => false }).sends("ana")).toBe(false);
  });

  it("gives a member's line a run of its own only where the conversation isn't confined yet", () => {
    const m = members({ trusted: () => new Set(["tia"]) }, { a: "ana" });
    expect(m.ownRun("b", "ana")).toBe(true);
    expect(m.ownRun("a", "ana")).toBe(false);
    for (const person of ["owner", "tia", undefined]) expect(m.ownRun("b", person)).toBe(false);
  });

  it("gives a user's line a run of its own where only the owner's phone was before", () => {
    const m = members({}, { a: "phone", b: "phone", c: "owner" }, { b: ["phone", "ben"], c: ["old-phone"] });
    expect([m.ownRun("a", "ana"), m.ownRun("c", "ana"), m.ownRun("b", "ana")]).toEqual([true, true, false]);
    expect([m.ownRun("a", "phone"), m.ownRun("b", "phone"), m.ownRun("nobody", "phone")]).toEqual([false, false, true]);
  });

  it("lets a member's turn reach only conversations no other member opened or wrote in", () => {
    const m = members({}, { a: "ana", b: "ben", c: "owner", d: "owner" }, { c: ["owner", "ana"], d: ["ben"] });
    expect(m.reads("a", "c")).toBe(true);
    expect(m.reads("a", "b")).toBe(false);
    expect(m.reads("a", "d")).toBe(false);
    expect(m.reads("c", "a")).toBe(true);
  });

  it("opens work handed on from a member's conversation as that member, even when an admin wrote last", () => {
    const m = members({}, { a: "owner", b: "owner" }, { a: ["ana", "owner"], b: ["owner"] });
    expect(m.memberOf("a")).toBe("ana");
    expect(m.memberOf("b")).toBeUndefined();
    expect(members({}, { c: "ben" }, { c: ["ana", "ben"] }).memberOf("c")).toBe("ben");
    expect(members({}, { c: "ben" }, { c: ["ana", "ben"] }).memberOf("c", "ana")).toBe("ana");
    expect(members({ shared: () => false }, { a: "ana" }).memberOf("a")).toBeUndefined();
  });

  it("leaves the owner's own conversations, and ones opened in the app, as they are", () => {
    const m = members({}, { a: "owner" }, { a: ["owner"], c: [] });
    expect(m.driven("a")).toBe(false);
    expect(m.driven("c")).toBe(false);
  });

  it("confines nothing on a server one person uses, or off a self-hosted server", () => {
    expect(members({ shared: () => false }, { a: "ana" }).driven("a")).toBe(false);
    expect(members({ selfHosted: false }, { a: "ana" }).driven("a")).toBe(false);
  });

  it("opens it as the user, not as the owner's phone that opened the conversation or asked", () => {
    const m = members({}, { a: "phone", b: "phone" }, { a: ["phone", "ana", "phone"], b: ["old-phone"] });
    expect([m.memberOf("a"), m.memberOf("a", "phone")]).toEqual(["ana", "ana"]);
    expect([m.memberOf("b"), m.memberOf("b", "old-phone"), m.memberOf("nobody", "phone")]).toEqual(["phone", "old-phone", "phone"]);
  });

  it("counts a person whose admin device is gone as a member", () => {
    const admins = new Set(["owner", "old-admin"]);
    const m = members({ admins: () => admins }, { a: "old-admin" });
    expect(m.driven("a")).toBe(false);
    admins.delete("old-admin");
    expect(m.driven("a")).toBe(true);
  });

  it("runs a trusted user's conversations at the bot's own level, and stops the moment the trust is taken away", () => {
    const trusted = new Set(["ana"]);
    const m = members({ trusted: () => trusted }, { a: "ana", b: "owner", c: "owner" }, { b: ["owner", "ana"], c: ["ana", "ben"] });
    expect(m.driven("a")).toBe(false);
    expect(m.driven("b")).toBe(false);
    expect(m.sends("ana")).toBe(false);
    expect(m.memberOf("a")).toBeUndefined();
    expect(m.driven("c")).toBe(true);
    expect(m.memberOf("c")).toBe("ben");
    trusted.delete("ana");
    expect(m.driven("a")).toBe(true);
    expect(m.sends("ana")).toBe(true);
  });
});

describe("who reads what a turn answers", () => {
  it("counts a person known to be a user, never a device nobody can name", () => {
    const m = members({}, { a: "phone", b: "owner", c: "ana" }, { b: ["owner", "old-admin"] });
    expect([m.driven("a"), m.driven("b"), m.answersUser("a"), m.answersUser("b"), m.answersUser("c")]).toEqual([true, true, false, false, true]);
    expect([m.user("phone"), m.user("ana")]).toEqual([false, true]);
  });
});
