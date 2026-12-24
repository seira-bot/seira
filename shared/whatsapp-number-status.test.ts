import { describe, expect, it } from "vitest";

import { numberStatusFromWire } from "./whatsapp-number-status.ts";

describe("numberStatusFromWire", () => {
  it("maps each wire state to a number state", () => {
    expect(numberStatusFromWire({ state: "pairing" })).toEqual({ state: "linking" });
    expect(numberStatusFromWire({ state: "connecting" })).toEqual({ state: "reconnecting" });
    expect(numberStatusFromWire({ state: "connected" })).toEqual({ state: "connected" });
    expect(numberStatusFromWire({ state: "disconnected" })).toEqual({ state: "reconnecting" });
    expect(numberStatusFromWire({ state: "logged_out" })).toEqual({ state: "signed_out" });
    expect(numberStatusFromWire({ state: "paused", until: 1_700_000_000_000 })).toEqual({ state: "paused", pausedUntil: 1_700_000_000_000 });
  });
});
