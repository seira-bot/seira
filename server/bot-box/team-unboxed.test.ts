import { describe, expect, it } from "vitest";

import { teamTurnsUnboxed } from "./team-unboxed.ts";

const box = (on: boolean, switchedOff = false) => ({ enabled: () => on, switchedOff: () => switchedOff });

describe("turns on a Team Cloud whose bot box is off", () => {
  it("run confined only on a Team Cloud whose machine refused the box", () => {
    expect(teamTurnsUnboxed({ id: "t1", name: "Acme" }, box(false, true))).toBe(false);
    expect(teamTurnsUnboxed({ id: "t1", name: "Acme" }, box(false))).toBe(true);
    expect(teamTurnsUnboxed({ id: "t1", name: "Acme" }, box(true))).toBe(false);
    expect(teamTurnsUnboxed(null, box(false))).toBe(false);
    expect(teamTurnsUnboxed(undefined, box(false))).toBe(false);
  });
});
