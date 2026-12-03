import { describe, expect, it } from "vitest";

import { ADD_WINDOW_MS, createPasskeyEnrollment } from "./passkey-enrollment.ts";

describe("passkey enrollment grants", () => {
  it("knows a session for 15 minutes and then forgets it", () => {
    let clock = 0;
    const grants = createPasskeyEnrollment({ now: () => clock });
    expect(grants.has("s1")).toBe(false);
    grants.give("s1");
    clock = ADD_WINDOW_MS - 1;
    expect(grants.has("s1")).toBe(true);
    clock = ADD_WINDOW_MS;
    expect(grants.has("s1")).toBe(false);
  });

  it("keeps at most 1000 grants and evicts the oldest", () => {
    let clock = 0;
    const grants = createPasskeyEnrollment({ now: () => clock });
    for (let n = 0; n < 1000; n += 1) {
      clock = n;
      grants.give(`s${n}`);
    }
    grants.give("s1000");
    expect(grants.has("s0")).toBe(false);
    expect(grants.has("s1")).toBe(true);
    expect(grants.has("s1000")).toBe(true);
  });

  it("starts the window again when the same session gets a new grant", () => {
    let clock = 0;
    const grants = createPasskeyEnrollment({ now: () => clock });
    grants.give("s1");
    clock = ADD_WINDOW_MS - 1;
    grants.give("s1");
    clock = ADD_WINDOW_MS + 5;
    expect(grants.has("s1")).toBe(true);
  });
});
