import { describe, expect, it } from "vitest";

import { checkPersonPairing, personOpening, personScopes, personScopesSnapshot, type PersonPairingInput } from "./person-pairing.ts";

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

describe("the code a pairing request opens", () => {
  const context = { lists, signedIn: () => false, unavailable: false };

  it("passes a request without a person through as it is", () => {
    expect(personOpening({ label: "Phone", scopes: ["admin" as const], ttlMs: 60_000 }, context)).toEqual({ ok: true, opening: { label: "Phone", scopes: ["admin"], ttlMs: 60_000 } });
  });

  it("names the person and the scopes the lists give the address", () => {
    expect(personOpening({ person: " ADA@example.test ", label: "Ada" }, context)).toEqual({ ok: true, opening: { label: "Ada", person: "ada@example.test", scopes: ["client"] } });
  });

  it("returns the refusal of the check", () => {
    expect(personOpening({ person: "ada@example.test", scopes: ["admin" as const] }, context)).toMatchObject({ ok: false, status: 403, code: "person_scope" });
    expect(personOpening({ person: "ada@example.test", tokenTtlMs: 60_000 }, context)).toMatchObject({ ok: false, status: 403, code: "person_unavailable" });
  });

  it("reads the lists again at each snapshot", () => {
    let current = lists;
    const snapshot = personScopesSnapshot(() => current);
    expect(snapshot()("ada@example.test")).toEqual(["client"]);
    current = { admins: [], members: [] };
    expect(snapshot()("ada@example.test")).toBeNull();
  });
});
