import { describe, expect, it } from "vitest";
import "../server-line-packs.ts";
import { teammateResultRow } from "./handoff-sent.ts";
import { createSelfHostedMembers, engineForMembers, type SelfHostedMemberDeps } from "./self-hosted-members.ts";

function members(over: Partial<SelfHostedMemberDeps> = {}, starters: Record<string, string> = {}, writers: Record<string, string[]> = {}) {
  return createSelfHostedMembers({
    selfHosted: true,
    shared: () => true,
    admins: () => new Set(["owner"]),
    trusted: () => new Set(),
    signedInAsUser: (person) => ["ana", "ben"].includes(person),
    starter: (threadId) => starters[threadId],
    writers: (threadId) => writers[threadId] ?? [],
    language: () => undefined,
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

describe("the engine a member's turn runs on", () => {
  const showsSkills = {}, keepsShell = { hidesOwnSkills: true }, confines = { hidesOwnSkills: true, guestTurns: "confined" as const };

  it("tells an engine that would show this server's skills from one that only keeps its shell", () => {
    expect([showsSkills, keepsShell, confines].map(engineForMembers)).toEqual(["refused", "shell", "confined"]);
  });

  it("refuses a member's conversation, and a member's first line in the owner's, only where the engine would show those skills", () => {
    const m = members({}, { a: "ana", b: "owner" }, { b: ["owner"] });
    expect(m.engineRefusal(showsSkills, "a")).toBeDefined();
    expect(m.engineRefusal(showsSkills, "b", "ana")).toBeDefined();
    for (const engine of [keepsShell, confines]) for (const threadId of ["a", "b"]) expect(m.engineRefusal(engine, threadId, "ana")).toBeUndefined();
  });

  it("answers a device nobody can name on every engine, for it may be the owner's own phone", () => {
    const m = members({}, { a: "phone", b: "owner", c: "phone" }, { b: ["owner", "old-admin"], c: ["ana"] });
    expect([m.driven("a"), m.driven("b"), m.answersUser("a"), m.answersUser("b"), m.user("phone")]).toEqual([true, true, false, false, false]);
    for (const threadId of ["a", "b"]) expect(m.engineRefusal(showsSkills, threadId, "phone")).toBeUndefined();
    // A user who writes there, or whose conversation handed the work on, reads the answer.
    expect(m.engineRefusal(showsSkills, "a", "ana")).toBeDefined();
    expect(m.engineRefusal(showsSkills, "c", "phone")).toBeDefined();
    expect(m.engineRefusal(showsSkills, "a", undefined, ["b", "c"])).toBeDefined();
    expect(m.engineRefusal(confines, "a", "ana", ["c"])).toBeUndefined();
  });

  it("leaves the owner's own turns, a trusted user's, and a server one person uses on every engine", () => {
    expect(members({}, { b: "owner" }, { b: ["owner"] }).engineRefusal(showsSkills, "b", "owner")).toBeUndefined();
    expect(members({ trusted: () => new Set(["ana"]) }, { a: "ana" }).engineRefusal(showsSkills, "a", "ana")).toBeUndefined();
    expect(members({ shared: () => false }, { a: "ana" }).engineRefusal(showsSkills, "a", "ana")).toBeUndefined();
  });

  it.each([
    ["en", "can't hide this server's own skills from users", "An admin can choose another AI for this bot, such as Claude Code, Codex or an API model."],
    ["pt-br", "não consegue esconder dos usuários as habilidades deste servidor", "Um admin pode escolher outra IA: Claude Code, Codex ou um modelo por API."],
    ["de", "kann die Skills dieses Servers nicht vor Nutzern verbergen", "Ein Admin kann eine andere wählen: Claude Code, Codex oder ein API-Modell."],
  ])("says why, and what an admin can do, in %s, whole in the row of a failed hand-off too", (language, why, next) => {
    const words = members({ language: () => language }, { a: "ana" }).engineRefusal(showsSkills, "a")!;
    expect(words).toContain(why);
    expect(teammateResultRow(language, { status: "failed", result: words }, "Scout", undefined, undefined)).toMatch(new RegExp(`${next.replaceAll(".", "\\.")}$`));
  });
});
