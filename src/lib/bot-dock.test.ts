import { describe, expect, it } from "vitest";

import { botDockBots, botDockCandidates, toggleBotDockChoice } from "./bot-dock";

const none = { viewerEmail: null, welcoming: null, order: [] as string[] };
const ids = (bots: Array<{ id: string }>) => bots.map((bot) => bot.id);

describe("botDockBots", () => {
  it("lists only pinned bots", () => {
    const bots = [{ id: "a", pinned: true }, { id: "b" }, { id: "c", pinned: true }];
    expect(ids(botDockBots(bots, none))).toEqual(["a", "c"]);
  });

  it("returns an empty list when no bot is pinned", () => {
    expect(botDockBots([{ id: "a" }, { id: "b" }], none)).toEqual([]);
    expect(botDockBots([], none)).toEqual([]);
  });

  it("drops hidden bots, the welcoming bot and someone else's default bot", () => {
    const bots = [
      { id: "hidden", pinned: true, hidden: true },
      { id: "sidebar-hidden", pinned: true, sidebarHidden: true },
      { id: "welcoming", pinned: true },
      { id: "theirs", pinned: true, defaultBot: { person: "sam@example.com" } },
      { id: "mine", pinned: true, defaultBot: { person: "me@example.com" } },
      { id: "plain", pinned: true },
    ];
    expect(ids(botDockBots(bots, { viewerEmail: "me@example.com", welcoming: "welcoming", order: [] }))).toEqual(["mine", "plain"]);
  });

  it("keeps a pinned main Chief of Staff", () => {
    const bots = [{ id: "chief", chiefOfStaff: true, pinned: true }, { id: "plain", pinned: true }];
    expect(ids(botDockBots(bots, none))).toEqual(["chief", "plain"]);
  });

  it("applies the saved order and keeps unsaved bots after it", () => {
    const bots = [{ id: "a", pinned: true }, { id: "b", pinned: true }, { id: "c", pinned: true }, { id: "d", pinned: true }];
    expect(ids(botDockBots(bots, { ...none, order: ["c", "a"] }))).toEqual(["c", "a", "b", "d"]);
  });

  it("does not reorder the input", () => {
    const bots = [{ id: "a", pinned: true }, { id: "b", pinned: true }];
    botDockBots(bots, { ...none, order: ["b", "a"] });
    expect(ids(bots)).toEqual(["a", "b"]);
  });
});

describe("the device's choice of bots in the strip", () => {
  const bots = [{ id: "a", pinned: true }, { id: "b", pinned: true }, { id: "c" }, { id: "d" }, { id: "gone", hidden: true }];

  it("takes a removed pinned bot out and puts added bots after the pinned ones, in the order added", () => {
    expect(ids(botDockBots(bots, { ...none, choice: { added: ["d", "c"], removed: ["a"] } }))).toEqual(["b", "d", "c"]);
  });

  it("ignores an added bot that is hidden, unknown, or already pinned", () => {
    expect(ids(botDockBots(bots, { ...none, choice: { added: ["gone", "missing", "b"], removed: [] } }))).toEqual(["a", "b"]);
  });

  it("offers every listed bot, the pinned ones first", () => {
    expect(ids(botDockCandidates(bots, { ...none, order: ["b"] }))).toEqual(["b", "a", "c", "d"]);
  });

  it("keeps the last choice for each bot", () => {
    let choice = { added: [] as string[], removed: [] as string[] };
    choice = toggleBotDockChoice(choice, "a", false);
    choice = toggleBotDockChoice(choice, "c", true);
    expect(choice).toEqual({ added: ["c"], removed: ["a"] });
    choice = toggleBotDockChoice(choice, "a", true);
    choice = toggleBotDockChoice(choice, "c", false);
    expect(choice).toEqual({ added: ["a"], removed: ["c"] });
    expect(ids(botDockBots(bots, { ...none, choice }))).toEqual(["a", "b"]);
  });
});
