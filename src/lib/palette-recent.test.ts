// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { readRecentPicks, recordPalettePick } from "./palette-recent";

beforeEach(() => localStorage.clear());

describe("recent palette picks", () => {
  it("lists the newest pick first and moves a repeated pick to the front", () => {
    recordPalettePick("a");
    recordPalettePick("b");
    recordPalettePick("a");
    expect(readRecentPicks()).toEqual(["a", "b"]);
  });

  it("keeps the last 20", () => {
    for (let i = 0; i < 25; i++) recordPalettePick(`row:${i}`);
    const picks = readRecentPicks();
    expect(picks).toHaveLength(20);
    expect(picks[0]).toBe("row:24");
    expect(picks.at(-1)).toBe("row:5");
  });

  it("keeps them under palette.recent on this device", () => {
    recordPalettePick("a");
    expect(JSON.parse(localStorage.getItem("palette.recent")!)).toEqual(["a"]);
  });

  it.each(["not json", "{\"a\":1}", "null", "[1,2,\"ok\"]"])("tolerates a stored value of %s", (stored) => {
    localStorage.setItem("palette.recent", stored);
    expect(Array.isArray(readRecentPicks())).toBe(true);
    recordPalettePick("fresh");
    expect(readRecentPicks()[0]).toBe("fresh");
  });
});
