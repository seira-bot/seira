import { describe, expect, it } from "vitest";

import { checkPersonPairing, personOpening, personScopes, personScopesSnapshot, type PersonPairingInput } from "./person-pairing.ts";

const lists = { admins: ["boss@example.test", "@corp.test"], members: ["ada@example.test"] };

const check = (over: Partial<PersonPairingInput> = {}) =>
  checkPersonPairing({ person: "ada@example.test", lists, signedIn: () => false, unavailable: false, ...over });

const unavailable = {
  ok: false,
  status: 403,
  code: "person_unavailable",
  error: "A sign-in code for one person is not available here.",
};

describe("the request for a sign-in code for one person", () => {
  it("refuses a member code", () => {
    expect(check({ scopes: ["client"] })).toEqual(unavailable);
  });

  it("refuses an admin code", () => {
    expect(check({ person: "boss@example.test", scopes: ["admin", "client"] })).toEqual(unavailable);
  });

  it.each([undefined, null, 5, "", "   ", "ada", "@example.test", "@", "a".repeat(321) + "@example.test"])("refuses %j", (person) => {
    expect(check({ person })).toEqual(unavailable);
  });

  it("refuses every person regardless of the lists or live sessions", () => {
    expect(check({ person: "eve@example.test" })).toEqual(unavailable);
    expect(check({ person: "carol@corp.test" })).toEqual(unavailable);
    expect(check({ signedIn: () => true })).toEqual(unavailable);
    expect(check({ person: "  ADA@Example.test " })).toEqual(unavailable);
  });

  it("refuses a person with tokenTtlMs or where people live elsewhere", () => {
    expect(check({ tokenTtlMs: 3_600_000 })).toEqual(unavailable);
    expect(check({ unavailable: true })).toEqual(unavailable);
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

  it("refuses requests with a person", () => {
    expect(personOpening({ person: "ada@example.test", scopes: ["client" as const] }, context)).toEqual(unavailable);
    expect(personOpening({ person: "boss@example.test", scopes: ["admin" as const] }, context)).toEqual(unavailable);
    expect(personOpening({ person: null }, context)).toEqual(unavailable);
  });

  it("reads the lists again at each snapshot", () => {
    let current = lists;
    const snapshot = personScopesSnapshot(() => current);
    expect(snapshot()("ada@example.test")).toEqual(["client"]);
    current = { admins: [], members: [] };
    expect(snapshot()("ada@example.test")).toBeNull();
  });
});
