import { describe, expect, it } from "vitest";

import { mergeSignInPatch, signInEnvRefusal, signInFromEnv, staleTrustPruned, trustedUsers } from "./sign-in-env.ts";

describe("sign-in lists from the environment", () => {
  it("leaves Settings in charge of a list whose variable is absent, empty or blank, as a compose file's ${X:-} passes it", () => {
    for (const value of [undefined, "", "  ", " , "]) {
      expect(signInFromEnv({ SEIRA_SIGNIN_EMAILS: value, SEIRA_SIGNIN_MEMBER_EMAILS: value }), JSON.stringify(value)).toEqual({});
    }
  });

  it("takes a list the environment names, lower-cased, each variable on its own", () => {
    expect(signInFromEnv({ SEIRA_SIGNIN_EMAILS: "Boss@Example.test, @team.example.test", SEIRA_SIGNIN_MEMBER_EMAILS: "" }))
      .toEqual({ admins: ["boss@example.test", "@team.example.test"] });
    expect(signInFromEnv({ SEIRA_SIGNIN_MEMBER_EMAILS: "ada@example.test carol@example.test" }))
      .toEqual({ members: ["ada@example.test", "carol@example.test"] });
  });
});

describe("a Settings change the environment would overrule", () => {
  const env = { SEIRA_SIGNIN_EMAILS: "", SEIRA_SIGNIN_MEMBER_EMAILS: "ada@example.test" };

  it("is refused for the list the environment decides, naming the variable and where to change it", () => {
    const refusal = signInEnvRefusal({ admins: [], members: ["ada@example.test", "new@example.test"] }, env);
    expect(refusal).toContain("SEIRA_SIGNIN_MEMBER_EMAILS is set where this server starts (its .env)");
    expect(refusal).toContain("as a member");
    expect(signInEnvRefusal({ admins: ["x@example.test"] }, { SEIRA_SIGNIN_EMAILS: "boss@example.test" })).toContain("SEIRA_SIGNIN_EMAILS");
  });

  it("goes ahead for a list the environment leaves to Settings, and for the decided list sent back unchanged", () => {
    // Settings sends both lists whenever it changes one: the decided one comes back as the server showed it.
    expect(signInEnvRefusal({ admins: ["boss@example.test"], members: ["ADA@example.test"] }, env)).toBeNull();
    expect(signInEnvRefusal({ members: ["new@example.test"] }, { SEIRA_SIGNIN_EMAILS: "", SEIRA_SIGNIN_MEMBER_EMAILS: "" })).toBeNull();
    expect(signInEnvRefusal(undefined, env)).toBeNull();
  });
});

describe("trusted users", () => {
  it("trusts only exact addresses still on the users list", () => {
    expect(trustedUsers({ members: ["Ana@x.io", "@x.io", "ben@x.io"], trusted: ["ana@x.io", "@x.io", "cid@x.io", "ANA@x.io"] })).toEqual(["ana@x.io"]);
    expect(trustedUsers(undefined)).toEqual([]);
  });

  it("keeps trust across a save of the lists only for users who stay on it", () => {
    const stored = { admins: ["o@x.io"], members: ["ana@x.io", "ben@x.io"], trusted: ["ana@x.io", "ben@x.io"], mailThroughSeira: true };
    expect(mergeSignInPatch(stored, { admins: ["o@x.io"], members: ["ana@x.io"] })).toEqual({ admins: ["o@x.io"], members: ["ana@x.io"], trusted: ["ana@x.io"], mailThroughSeira: true });
    expect(mergeSignInPatch(stored, { admins: ["o@x.io", "ben@x.io"], members: ["ana@x.io"] }).trusted).toEqual(["ana@x.io"]);
  });

  it("saves the trusted users alone without touching the lists", () => {
    const stored = { admins: ["o@x.io"], members: ["ana@x.io", "ben@x.io"] };
    expect(mergeSignInPatch(stored, { trusted: ["ben@x.io", "eve@x.io"] })).toEqual({ ...stored, trusted: ["ben@x.io"] });
    expect(mergeSignInPatch({ ...stored, trusted: ["ben@x.io"] }, { trusted: [] })).toEqual({ ...stored, trusted: [] });
  });

  it("trusts a user the environment lists, though the saved users list is empty", () => {
    const env = { SEIRA_SIGNIN_MEMBER_EMAILS: "ana@x.io" };
    expect(mergeSignInPatch({}, { trusted: ["ana@x.io", "ben@x.io"] }, env)).toEqual({ trusted: ["ana@x.io"] });
  });

  it("drops at start the trust of users no longer let in, so adding them back to the environment brings no trust back", () => {
    expect(staleTrustPruned({ members: ["ana@x.io"], trusted: ["ana@x.io", "ben@x.io"] })).toEqual(["ana@x.io"]);
    expect(staleTrustPruned({ members: ["ana@x.io"], trusted: ["ana@x.io"] })).toBeNull();
    expect(staleTrustPruned({ members: ["ana@x.io"] })).toBeNull();
    expect(staleTrustPruned(undefined)).toBeNull();
  });
});
