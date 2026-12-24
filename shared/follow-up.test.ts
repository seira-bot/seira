import { describe, expect, it } from "vitest";

import { followUpChoices, parseFollowUp, resolveFollowUp } from "./follow-up.ts";

describe("a message sent while a bot works", () => {
  it("is an ordinary send when nothing runs, whatever key or setting", () => {
    for (const alternate of [false, true]) {
      for (const preferred of ["steer", "queue"] as const) {
        expect(resolveFollowUp({ running: false, alternate, preferred, canSteer: true })).toBeNull();
        expect(resolveFollowUp({ running: false, alternate, preferred, canSteer: false })).toBeNull();
      }
    }
  });

  it("does the setting on Enter and the other one with Ctrl/⌘, steering by default", () => {
    expect(resolveFollowUp({ running: true, alternate: false, canSteer: true })).toBe("steer");
    expect(resolveFollowUp({ running: true, alternate: true, canSteer: true })).toBe("queue");
    expect(resolveFollowUp({ running: true, alternate: false, preferred: "steer", canSteer: true })).toBe("steer");
    expect(resolveFollowUp({ running: true, alternate: true, preferred: "steer", canSteer: true })).toBe("queue");
    expect(resolveFollowUp({ running: true, alternate: false, preferred: "queue", canSteer: true })).toBe("queue");
    expect(resolveFollowUp({ running: true, alternate: true, preferred: "queue", canSteer: true })).toBe("steer");
  });

  it("always queues when the running turn cannot take steering", () => {
    for (const alternate of [false, true]) {
      for (const preferred of ["steer", "queue"] as const) {
        expect(resolveFollowUp({ running: true, alternate, preferred, canSteer: false })).toBe("queue");
      }
    }
  });

  it("lets the choice beside Send stand in for the setting", () => {
    const now = (chosen: "steer" | "queue" | "restart", alternate: boolean, canSteer = true) =>
      resolveFollowUp({ running: true, alternate, preferred: "steer", chosen, canSteer });
    expect([now("queue", false), now("queue", true)]).toEqual(["queue", "steer"]);
    expect([now("restart", false), now("restart", true)]).toEqual(["restart", "steer"]);
    expect([now("restart", false, false), now("restart", true, false)]).toEqual(["restart", "queue"]);
    expect([now("steer", false, false), now("steer", true, false)]).toEqual(["queue", "queue"]);
    expect(resolveFollowUp({ running: false, alternate: false, chosen: "restart", canSteer: true })).toBeNull();
  });

  it("offers the ways in one order, without the one a turn cannot take", () => {
    expect(followUpChoices(true)).toEqual(["steer", "queue", "restart"]);
    expect(followUpChoices(false)).toEqual(["queue", "restart"]);
  });

  it("reads the wire value: absent, one of the three, or refused", () => {
    expect(parseFollowUp(undefined)).toBeUndefined();
    expect(parseFollowUp(null)).toBeUndefined();
    for (const value of ["steer", "queue", "restart"]) expect(parseFollowUp(value)).toBe(value);
    for (const value of ["auto", "", true, 1, "Queue"]) expect(parseFollowUp(value)).toBeNull();
  });
});
