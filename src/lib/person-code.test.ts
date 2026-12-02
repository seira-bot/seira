import { describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({ calls: [] as Array<{ path: string; init?: { method?: string; body?: string } }>, person: "bob@acme.test" as string | undefined, get: {} as unknown }));
vi.mock("@/state/api", () => ({
  api: async (path: string, init?: { method?: string; body?: string }) => {
    fixture.calls.push({ path, init });
    if (!init?.method) return fixture.get;
    if (init.method === "DELETE") return {};
    return { id: "p1", code: "ABC-123", expiresAt: 1, url: null, inviteUrl: null, hint: null, person: fixture.person };
  },
}));
const { codeEndTime, personCodeErrorKey, personNeedsCode, requestPersonCode, serverGivesPersonCodes, serverSupportsPersonCodes } = await import("./person-code");
const calls = fixture.calls;

const refusal = (code: string) => Object.assign(new Error("refused"), { status: 403, body: { code } });

describe("person code", () => {
  it("asks for a code for one address", async () => {
    calls.length = 0;
    fixture.person = "bob@acme.test";
    const offer = await requestPersonCode("Bob@Acme.test", "member");
    expect(offer.code).toBe("ABC-123");
    expect(calls).toHaveLength(1);
  });

  it("sends the scopes of the role", async () => {
    for (const [role, scopes] of [["member", ["client"]], ["admin", ["admin", "client"]]] as const) {
      calls.length = 0;
      await requestPersonCode("bob@acme.test", role);
      expect(calls[0]).toEqual({ path: "/api/auth/pairing", init: { method: "POST", body: JSON.stringify({ person: "bob@acme.test", scopes }) } });
    }
  });

  it("cancels a code that is not for the address and does not return it", async () => {
    for (const person of [undefined, "", "other@acme.test"]) {
      calls.length = 0;
      fixture.person = person;
      await expect(requestPersonCode("bob@acme.test", "member")).rejects.toMatchObject({ body: { code: "person_mismatch" } });
      expect(calls.map((call) => `${call.init?.method} ${call.path}`)).toEqual(["POST /api/auth/pairing", "DELETE /api/auth/pairing/p1"]);
    }
    fixture.person = "bob@acme.test";
    expect(personCodeErrorKey(Object.assign(new Error("x"), { body: { code: "person_mismatch" } }))).toBe("personCode.failed");
  });

  it("offers the action only when the server says it supports person codes", async () => {
    fixture.get = { personCodes: true };
    expect(await serverSupportsPersonCodes()).toBe(true);
    fixture.get = {};
    expect(await serverSupportsPersonCodes()).toBe(false);
    fixture.get = { personCodes: "yes" };
    expect(await serverSupportsPersonCodes()).toBe(false);
  });

  it("names each refusal in plain words", () => {
    expect(personCodeErrorKey(refusal("person_signed_in"))).toBe("personCode.signedIn");
    expect(personCodeErrorKey(refusal("person_not_listed"))).toBe("personCode.notListed");
    for (const code of ["person_invalid", "person_scope", "person_unavailable", "other"]) expect(personCodeErrorKey(refusal(code))).toBe("personCode.failed");
    expect(personCodeErrorKey(new Error("x"))).toBe("personCode.failed");
    expect(personCodeErrorKey(null)).toBe("personCode.failed");
  });

  const row = { isDomain: false, devices: 0 };
  it("offers a code only for a listed address with no device", () => {
    expect(personNeedsCode(row)).toBe(true);
    expect(personNeedsCode({ ...row, isDomain: true })).toBe(false);
    expect(personNeedsCode({ ...row, via: "@acme.test" })).toBe(false);
    expect(personNeedsCode({ ...row, devices: 1 })).toBe(false);
  });

  it("offers no code where the server does not manage its own people", () => {
    expect(serverGivesPersonCodes({ membership: { authority: "local", pairingCodes: true } })).toBe(true);
    expect(serverGivesPersonCodes({ cloudHome: true })).toBe(false);
    expect(serverGivesPersonCodes({ membership: { authority: "portal", pairingCodes: true } })).toBe(false);
    expect(serverGivesPersonCodes({ membership: { authority: "local", pairingCodes: false } })).toBe(false);
  });

  it("names the day when the code ends after today", () => {
    const now = new Date(2026, 11, 3, 9, 0).getTime();
    expect(codeEndTime(new Date(2026, 11, 3, 22, 30).getTime(), now)).toMatch(/^10:30\sPM$/);
    const tomorrow = codeEndTime(new Date(2026, 11, 4, 9, 0).getTime(), now);
    expect(tomorrow).toContain("Fri");
    expect(tomorrow).toContain("9:00");
  });
});
