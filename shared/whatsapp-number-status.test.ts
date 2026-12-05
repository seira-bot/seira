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

  it("shows the days left before WhatsApp unlinks a number whose phone is offline for 10 days or more", () => {
    expect(numberStatusFromWire({ state: "connected", phone_offline_days: 9 })).toEqual({ state: "connected" });
    expect(numberStatusFromWire({ state: "connected", phone_offline_days: 10 })).toEqual({ state: "connected", phoneOfflineDays: 10, unlinkInDays: 4 });
    expect(numberStatusFromWire({ state: "disconnected", phone_offline_days: 13 })).toEqual({ state: "reconnecting", phoneOfflineDays: 13, unlinkInDays: 1 });
    expect(numberStatusFromWire({ state: "connecting", phone_offline_days: 20 })).toEqual({ state: "reconnecting", phoneOfflineDays: 20, unlinkInDays: 0 });
  });

  it("shows no countdown for a number that is signed out or still linking", () => {
    expect(numberStatusFromWire({ state: "logged_out", phone_offline_days: 20 })).toEqual({ state: "signed_out" });
    expect(numberStatusFromWire({ state: "pairing", phone_offline_days: 20 })).toEqual({ state: "linking" });
  });
});
