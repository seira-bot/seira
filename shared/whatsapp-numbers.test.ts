import { describe, expect, it } from "vitest";

import { renamedNumber, restoreNumber, whatsappStatusLine, withoutNumber, type WhatsAppNumberView } from "./whatsapp-numbers";

const clock = (epochMs: number) => `at ${epochMs}`;
const make = (id: string): WhatsAppNumberView => ({ id, name: id, phone: "+1 555 0100", status: { state: "connected" }, holders: [], groups: "mentioned", privateCount: 0, dailyLimit: 30 });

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

describe("removing and restoring a number", () => {
  it("takes the number out and puts it back at its place", () => {
    const list = [make("a"), make("b"), make("c")];
    const without = withoutNumber(list, "b");
    expect(without.map((number) => number.id)).toEqual(["a", "c"]);
    expect(restoreNumber(without, make("b"), 1).map((number) => number.id)).toEqual(["a", "b", "c"]);
  });

  it("keeps the list when the number is already back or the place is out of range", () => {
    const list = [make("a"), make("b")];
    expect(restoreNumber(list, make("b"), 0).map((number) => number.id)).toEqual(["a", "b"]);
    expect(restoreNumber([make("a")], make("z"), 9).map((number) => number.id)).toEqual(["a", "z"]);
    expect(restoreNumber([make("a")], make("z"), -4).map((number) => number.id)).toEqual(["z", "a"]);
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
