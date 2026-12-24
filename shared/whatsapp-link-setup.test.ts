import { describe, expect, it } from "vitest";

import { holdersFromSetup, initialLinkSetup, linkSetupReady, numberFromSetup, numberSetupOf, type WhatsAppSetupBot, type WhatsAppSetupDepartment } from "./whatsapp-link-setup";

const bots: WhatsAppSetupBot[] = [{ id: "b1", name: "Kiri" }, { id: "b2", name: "Milo" }];
const departments: WhatsAppSetupDepartment[] = [{ id: "d1", name: "Customer service", members: ["Theo", "Kiri"] }];

describe("initialLinkSetup", () => {
  it("starts on A department when one exists, with All chats and Whoever is free", () => {
    expect(initialLinkSetup("Shop line", bots, departments)).toEqual({ name: "Shop line", choice: "department", botId: "b1", departmentId: "d1", pick: "free", scope: "all" });
  });

  it("starts on One bot when there is no department", () => {
    expect(initialLinkSetup("Shop line", bots, []).choice).toBe("bot");
  });
});

describe("linkSetupReady", () => {
  const setup = initialLinkSetup("Shop line", bots, departments);

  it("needs a known bot for One bot and a known department for A department", () => {
    expect(linkSetupReady({ ...setup, choice: "bot" }, bots, departments)).toBe(true);
    expect(linkSetupReady({ ...setup, choice: "bot", botId: null }, bots, departments)).toBe(false);
    expect(linkSetupReady({ ...setup, choice: "bot", botId: "gone" }, bots, departments)).toBe(false);
    expect(linkSetupReady({ ...setup, choice: "department", departmentId: null }, bots, departments)).toBe(false);
  });

  it("needs nothing more for Several bots", () => {
    expect(linkSetupReady({ ...setup, choice: "several", botId: null, departmentId: null }, [], [])).toBe(true);
  });
});

describe("holdersFromSetup", () => {
  const setup = initialLinkSetup("Shop line", bots, departments);

  it("gives one answering bot the chosen chats", () => {
    expect(holdersFromSetup({ ...setup, choice: "bot", botId: "b2", scope: "new" }, bots, departments, "h")).toEqual([
      { id: "h", name: "Milo", kind: "bot", role: "answers", scope: "new" },
    ]);
  });

  it("gives one department with its way to pick a bot", () => {
    expect(holdersFromSetup({ ...setup, pick: "turns" }, bots, departments, "h")).toEqual([
      { id: "h", name: "Customer service", kind: "department", role: "answers", scope: "all", pick: "turns" },
    ]);
  });

  it("gives no holder for Several bots, and none for a bot that is gone", () => {
    expect(holdersFromSetup({ ...setup, choice: "several" }, bots, departments, "h")).toEqual([]);
    expect(holdersFromSetup({ ...setup, choice: "bot", botId: "gone" }, bots, departments, "h")).toEqual([]);
  });
});

describe("numberFromSetup", () => {
  it("builds a connected number with the default limit and the typed name", () => {
    const setup = { ...initialLinkSetup("  Shop   line ", bots, departments), choice: "bot" as const };
    const number = numberFromSetup(setup, "+15550100505", "n9", bots, departments);
    expect(number).toMatchObject({ id: "n9", name: "Shop line", phone: "+15550100505", status: { state: "connected" }, groups: "mentioned", privateCount: 0, dailyLimit: 30 });
    expect(number.holders.map((holder) => holder.name)).toEqual(["Kiri"]);
  });

  it("falls back to the phone number when the name is empty", () => {
    expect(numberFromSetup({ ...initialLinkSetup("   ", bots, departments) }, "+15550100505", "n9", bots, departments).name).toBe("+15550100505");
  });
});

describe("numberSetupOf", () => {
  const setup = { ...initialLinkSetup("  Shop   line ", bots, departments), scope: "new" as const, pick: "turns" as const };

  it("names the one holder that was chosen, and what belongs to it", () => {
    expect(numberSetupOf({ ...setup, choice: "bot" })).toEqual({ name: "Shop line", holder: { kind: "bot", id: "b1", scope: "new" } });
    expect(numberSetupOf(setup)).toEqual({ name: "Shop line", holder: { kind: "department", id: "d1", scope: "new", pick: "turns" } });
  });

  it("has no holder for Several bots, and no name when there is none", () => {
    expect(numberSetupOf({ ...setup, name: "  ", choice: "several" })).toEqual({ holder: null });
  });
});
