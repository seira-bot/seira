import { describe, expect, it } from "vitest";

import { GROUP_TAG_WAKE_CAP, groupTagWakes } from "./group-tag-cap.ts";

const bots = ["Ada", "Bo", "Cy", "Dee", "Eli", "Fay", "Gus"].map((name, at) => ({
  id: name.toLowerCase(), name, section: at < 6 ? "Research" : "Design", hidden: false,
}));
const names = (text: string, options?: Parameters<typeof groupTagWakes>[2], members = bots) => groupTagWakes(text, members, options).map(({ name }) => name);
const all = bots.map(({ name }) => name);

describe("the bots a line's group tags wake", () => {
  it.each(["@everyone hi", "@room hi", "@all hi"])("counts the whole room for %s", (text) => {
    expect(names(text)).toEqual(all);
    expect(all.length).toBeGreaterThan(GROUP_TAG_WAKE_CAP);
  });

  it("counts a department's bots, and two departments together", () => {
    expect(names("@Research look")).toEqual(all.slice(0, 6));
    expect(names("@Design and @Research look")).toEqual(all);
  });

  it("counts nobody for a line that only names bots, or tags no one", () => {
    expect(names(all.map((name) => `@${name}`).join(" "))).toEqual([]);
    expect(names("hello all")).toEqual([]);
  });

  it("leaves out archived bots and bots that take no work", () => {
    expect(names("@all hi", { paused: ["bo"] }, bots.map((bot) => ({ ...bot, hidden: bot.id === "ada" })))).toEqual(all.slice(2));
  });

  it("leaves out a held bot unless the line brings it back", () => {
    const holds = { ada: { at: 1 }, bo: { at: 1 } };
    expect(names("@Research look", { holds })).toEqual(["Cy", "Dee", "Eli", "Fay"]);
    expect(names("@Research look, @Ada too", { holds })).toEqual(["Ada", "Cy", "Dee", "Eli", "Fay"]);
    expect(names("@everyone look", { holds })).toEqual(all);
  });

  it("counts a named group's bots, and nobody for a line that stops them", () => {
    const groups = [{ name: "Reviewers", memberIds: ["ada", "bo", "cy", "dee", "eli", "gus"] }];
    expect(names("@Reviewers look", { groups })).toEqual(["Ada", "Bo", "Cy", "Dee", "Eli", "Gus"]);
    expect(names("stop @Reviewers", { groups })).toEqual([]);
  });

  it("counts nobody when the line stops the whole room", () => {
    expect(names("@everyone stop")).toEqual([]);
  });
});
