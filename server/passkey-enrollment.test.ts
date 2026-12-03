import { describe, expect, it } from "vitest";

import { ADD_WINDOW_MS, createPasskeyEnrollment } from "./passkey-enrollment.ts";

const her = { email: "her@example.test", userId: "acct-1" };

describe("passkey enrollment grants", () => {
  it("knows a session for 15 minutes and then forgets it", () => {
    let clock = 0;
    const grants = createPasskeyEnrollment({ now: () => clock });
    expect(grants.has("s1", her)).toBe(false);
    grants.give("s1", her);
    clock = ADD_WINDOW_MS - 1;
    expect(grants.has("s1", her)).toBe(true);
    clock = ADD_WINDOW_MS;
    expect(grants.has("s1", her)).toBe(false);
  });

  it("keeps at most 1000 grants and evicts the oldest", () => {
    let clock = 0;
    const grants = createPasskeyEnrollment({ now: () => clock });
    for (let n = 0; n < 1000; n += 1) {
      clock = n;
      grants.give(`s${n}`, { email: `p${n}@example.test`, userId: `acct-${n}` });
    }
    grants.give("s1000", her);
    expect(grants.has("s0", { email: "p0@example.test", userId: "acct-0" })).toBe(false);
    expect(grants.has("s1", { email: "p1@example.test", userId: "acct-1" })).toBe(true);
    expect(grants.has("s1000", her)).toBe(true);
  });

  it("starts the window again when the same session gets a new grant", () => {
    let clock = 0;
    const grants = createPasskeyEnrollment({ now: () => clock });
    grants.give("s1", her);
    clock = ADD_WINDOW_MS - 1;
    grants.give("s1", her);
    clock = ADD_WINDOW_MS + 5;
    expect(grants.has("s1", her)).toBe(true);
  });

  it("answers only for the account and address that the grant was given to", () => {
    const grants = createPasskeyEnrollment({ now: () => 0 });
    grants.give("s1", her);
    expect(grants.has("s1", { email: "Her@Example.test ", userId: "acct-1" })).toBe(true);
    expect(grants.has("s1", { email: "her@example.test", userId: "acct-2" })).toBe(false);
    expect(grants.has("s1", { email: "her@example.test" })).toBe(false);
    expect(grants.has("s1", { email: "other@example.test", userId: "acct-1" })).toBe(false);
  });

  it("ends the grants of the old account when the address signs in as another account", () => {
    const grants = createPasskeyEnrollment({ now: () => 0 });
    grants.give("old", her);
    grants.give("other", { email: "other@example.test", userId: "acct-7" });
    grants.give("new", { email: "her@example.test", userId: "acct-2" });
    expect(grants.has("old", her)).toBe(false);
    expect(grants.has("new", { email: "her@example.test", userId: "acct-2" })).toBe(true);
    expect(grants.has("other", { email: "other@example.test", userId: "acct-7" })).toBe(true);
    grants.give("again", her);
    expect(grants.has("new", { email: "her@example.test", userId: "acct-2" })).toBe(false);
  });

  it("endOthers ends the grants of other accounts for the address and keeps the rest", () => {
    const grants = createPasskeyEnrollment({ now: () => 0 });
    grants.give("old", her);
    grants.give("other", { email: "other@example.test", userId: "acct-7" });
    grants.endOthers({ email: "HER@example.test", userId: "acct-2" });
    expect(grants.has("old", her)).toBe(false);
    expect(grants.has("other", { email: "other@example.test", userId: "acct-7" })).toBe(true);
    grants.give("kept", her);
    grants.endOthers(her);
    expect(grants.has("kept", her)).toBe(true);
  });
});
