import { describe, expect, it } from "vitest";

import { numbersOfBot, numberViews, renamedNumber, whatsappPhoneOf, whatsappStatusLine, type WhatsAppNumberRecord, type WhatsAppNumberView } from "./whatsapp-numbers";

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
  const record: WhatsAppNumberRecord = { id: "n1", status: { state: "connected" }, holders: [], rules: [], groups: "mentioned", privateCount: 0, dailyLimit: 30 };

  it("names a number by its name, then its phone number, then the fixed name", () => {
    const names = [{ ...record, name: "Shop", phone: "+15550100505" }, { ...record, phone: "+15550100505" }, record];
    expect(numberViews(names, [], "WhatsApp", "Gone").map(({ name, phone }) => [name, phone])).toEqual([["Shop", "+15550100505"], ["+15550100505", "+15550100505"], ["WhatsApp", ""]]);
  });

  it("names each holder, also one that is not there any more", () => {
    const holders = [{ id: "b1", kind: "bot", role: "answers", scope: "all" }, { id: "b2", kind: "bot", role: "read", scope: "all" }, { id: "Care", kind: "department", role: "send", scope: "new" }] as const;
    expect(numberViews([{ ...record, holders }], [{ id: "b1", name: "Kiri" }], "WhatsApp", "Gone")[0]!.holders.map(({ name }) => name)).toEqual(["Kiri", "Gone", "Care"]);
  });
});

describe("numbersOfBot", () => {
  const number = (id: string, holders: WhatsAppNumberView["holders"]): WhatsAppNumberView => ({ id, name: id.toUpperCase(), phone: "", status: { state: "connected" }, holders, rules: [], groups: "mentioned", privateCount: 0, dailyLimit: 30 });
  const care = { id: "Care", name: "Care", kind: "department", role: "answers", scope: "all", members: ["b1", "b2"] } as const;
  const own = { id: "b1", name: "Kiri", kind: "bot", role: "read", scope: "all" } as const;

  it("gives each number of the bot with its role", () => {
    expect(numbersOfBot([number("n1", [own]), number("n2", []), number("n3", [{ ...own, role: "send" }])], { id: "b1" })).toEqual([
      { id: "n1", name: "N1", role: "read" }, { id: "n3", name: "N3", role: "send" },
    ]);
  });

  it("names the department, and lets the bot's own role win over it", () => {
    expect(numbersOfBot([number("n1", [care])], { id: "b2", section: " Care " })).toEqual([{ id: "n1", name: "N1", role: "answers", department: "Care" }]);
    expect(numbersOfBot([number("n1", [care, own])], { id: "b1", section: "Care" })).toEqual([{ id: "n1", name: "N1", role: "read" }]);
  });

  it("leaves out a bot that left the department, one that joined it later, and one that moved to another server", () => {
    const numbers = [number("n1", [care])];
    expect(numbersOfBot(numbers, { id: "b2" })).toEqual([]);
    expect(numbersOfBot(numbers, { id: "b3", section: "Care" })).toEqual([]);
    expect(numbersOfBot(numbers, { id: "b2", section: "Care", movedTo: {} })).toEqual([]);
  });

  it("does not take a bot for a department with the same id", () => {
    expect(numbersOfBot([number("n1", [{ ...care, id: "b3" }])], { id: "b3" })).toEqual([]);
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
