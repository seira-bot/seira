import { describe, expect, it } from "vitest";

import { checkPersonPairing, personScopes, type PersonPairingInput } from "./person-pairing.ts";

const lists = { admins: ["boss@example.test", "@corp.test"], members: ["ada@example.test"] };

const check = (over: Partial<PersonPairingInput> = {}) =>
  checkPersonPairing({ person: "ada@example.test", lists, signedIn: () => false, unavailable: false, ...over });

describe("the request for a sign-in code for one person", () => {
  it("gives a member client access", () => {
    expect(check()).toEqual({ ok: true, email: "ada@example.test", scopes: ["client"] });
  });

  it("gives an admin both scopes", () => {
    expect(check({ person: "boss@example.test" })).toEqual({ ok: true, email: "boss@example.test", scopes: ["admin", "client"] });
  });

  it("folds case and spaces", () => {
    expect(check({ person: "  ADA@Example.test " })).toMatchObject({ ok: true, email: "ada@example.test" });
  });

  it("accepts a named subset of the scopes", () => {
    expect(check({ person: "boss@example.test", scopes: ["client"] })).toEqual({ ok: true, email: "boss@example.test", scopes: ["client"] });
    expect(check({ scopes: [] })).toMatchObject({ ok: true, scopes: ["client"] });
  });

  it.each([undefined, null, 5, "", "   ", "ada", "@example.test", "@", "a".repeat(321) + "@example.test"])("refuses %j as person_invalid", (person) => {
    expect(check({ person })).toMatchObject({ ok: false, status: 400, code: "person_invalid" });
  });

  it("refuses an address the lists do not name", () => {
    expect(check({ person: "eve@example.test" })).toMatchObject({ ok: false, status: 403, code: "person_not_listed" });
  });

  it("does not count a match through a domain entry", () => {
    expect(check({ person: "carol@corp.test" })).toMatchObject({ ok: false, status: 403, code: "person_not_listed" });
  });

  it("refuses a scope that the lists do not give the address", () => {
    expect(check({ scopes: ["admin"] })).toMatchObject({ ok: false, status: 403, code: "person_scope" });
    expect(check({ scopes: ["admin", "client"] })).toMatchObject({ ok: false, status: 403, code: "person_scope" });
  });

  it("refuses an address with a live session", () => {
    const seen: string[] = [];
    expect(check({ signedIn: (email) => { seen.push(email); return true; } })).toMatchObject({ ok: false, status: 409, code: "person_signed_in" });
    expect(seen).toEqual(["ada@example.test"]);
  });

  it("refuses a person with tokenTtlMs", () => {
    expect(check({ tokenTtlMs: 3_600_000 })).toMatchObject({ ok: false, status: 403, code: "person_unavailable" });
  });

  it("refuses where the people live elsewhere", () => {
    expect(check({ unavailable: true })).toMatchObject({ ok: false, status: 403, code: "person_unavailable" });
  });

  it("words each refusal as plain text", () => {
    for (const result of [check({ person: 1 }), check({ person: "x@y.test" }), check({ scopes: ["admin"] }), check({ signedIn: () => true }), check({ unavailable: true })]) {
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toMatch(/^[A-Z][^/{}]*\.$/);
    }
  });
});

describe("the scopes an exact entry gives an address", () => {
  it("names an admin and a member by their own entry only", () => {
    expect(personScopes("boss@example.test", lists)).toEqual(["admin", "client"]);
    expect(personScopes("ada@example.test", lists)).toEqual(["client"]);
    expect(personScopes("anyone@corp.test", lists)).toBeNull();
    expect(personScopes("@corp.test", lists)).toBeNull();
  });
});
