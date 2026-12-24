import { describe, expect, it } from "vitest";

import { numberViews, renamedNumber, whatsappPhoneOf, whatsappStatusLine, type WhatsAppNumberRecord } from "./whatsapp-numbers";

const clock = (epochMs: number) => `at ${epochMs}`;

describe("whatsappStatusLine", () => {
  it("says Connected when nothing is wrong", () => {
    expect(whatsappStatusLine({ state: "connected" }, clock)).toEqual({ key: "connected", tone: "ok" });
  });

  it("warns when the phone has been offline", () => {
    expect(whatsappStatusLine({ state: "connected", phoneOfflineDays: 11, unlinkInDays: 3 }, clock)).toEqual({ key: "phoneOffline", tone: "warn", params: { days: 11 } });
  });

  it("marks a signed out number as off and a number that is working on it as busy", () => {
    expect(whatsappStatusLine({ state: "signed_out" }, clock).tone).toBe("off");
    for (const state of ["linking", "reconnecting", "updating"] as const) expect(whatsappStatusLine({ state }, clock).tone).toBe("busy");
  });

  it("names the end of a pause only when it is known", () => {
    expect(whatsappStatusLine({ state: "paused" }, clock)).toEqual({ key: "paused", tone: "warn" });
    expect(whatsappStatusLine({ state: "paused", pausedUntil: 5000 }, clock)).toEqual({ key: "pausedUntil", tone: "warn", params: { time: "at 5000" } });
  });
});

describe("whatsappPhoneOf", () => {
  it("takes the phone number, also from the address of one device, and never the other address", () => {
    expect(whatsappPhoneOf(["123456789012345@lid", "15550100505:7@s.whatsapp.net"])).toBe("+15550100505");
    expect(whatsappPhoneOf(["123456789012345@lid"])).toBeUndefined();
    expect(whatsappPhoneOf([])).toBeUndefined();
  });
});

describe("numberViews", () => {
  const record: WhatsAppNumberRecord = { id: "n1", status: { state: "connected" }, holders: [], groups: "mentioned", privateCount: 0, dailyLimit: 30 };

  it("names a number by its name, then its phone number, then the fixed name", () => {
    const names = [{ ...record, name: "Shop", phone: "+15550100505" }, { ...record, phone: "+15550100505" }, record];
    expect(numberViews(names, [], "WhatsApp", "Gone").map(({ name, phone }) => [name, phone])).toEqual([["Shop", "+15550100505"], ["+15550100505", "+15550100505"], ["WhatsApp", ""]]);
  });

  it("names each holder, also one that is not there any more", () => {
    const holders = [{ id: "b1", kind: "bot", role: "answers", scope: "all" }, { id: "b2", kind: "bot", role: "read", scope: "all" }, { id: "Care", kind: "department", role: "send", scope: "new" }] as const;
    expect(numberViews([{ ...record, holders }], [{ id: "b1", name: "Kiri" }], "WhatsApp", "Gone")[0]!.holders.map(({ name }) => name)).toEqual(["Kiri", "Gone", "Care"]);
  });
});

describe("renamedNumber", () => {
  it("trims and joins spaces", () => {
    expect(renamedNumber("Old", "  Shop   support ")).toBe("Shop support");
  });

  it("keeps the old name when nothing is typed", () => {
    expect(renamedNumber("Old", "   ")).toBe("Old");
  });

  it("cuts a very long name at 60 characters", () => {
    expect(renamedNumber("Old", "x".repeat(80))).toHaveLength(60);
  });
});
