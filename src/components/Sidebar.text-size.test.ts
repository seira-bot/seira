import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const here = dirname(fileURLToPath(import.meta.url));
const MIN_PX = 12;

/** Marks on the corner of a 16-36px icon or avatar: the row or its label says the same in full-size text. */
const BADGES = [
  { file: "SidebarActiveThreads.tsx", on: "absolute -right-0.5 -top-0.5" },
  { file: "SidebarBotMarkBadge.tsx", on: "const BADGE_SIZE" },
  { file: "SidebarConnectApps.tsx", on: "face.label.slice(0, 1)" },
  { file: "SidebarInboxRow.tsx", on: "absolute -right-0.5 -top-0.5" },
  { file: "SidebarPeople.tsx", on: "absolute -right-0.5 -top-0.5" },
  { file: "SidebarTiles.tsx", on: 'data-testid="waiting-dot"' },
];

const lines = readdirSync(here)
  .filter((file) => /^Sidebar\w*\.tsx$/.test(file))
  .flatMap((file) => readFileSync(join(here, file), "utf8").split("\n").map((text, index) => ({ file, text, at: `${file}:${index + 1}` })));

/** The class lists on a line, so one element's opacity is not read as its neighbour's. */
const classLists = (text: string): string[] => [...text.matchAll(/"([^"]*)"/g)].map(([, list]) => list!);

describe("sidebar text", () => {
  it("is at least 12px, except the marks on icons and avatars", () => {
    const small = lines.filter(({ file, text }) =>
      [...text.matchAll(/(?<![\w-])text-\[([\d.]+)px\]/g)].some(([, px]) => Number(px) < MIN_PX)
      && !BADGES.some((badge) => badge.file === file && text.includes(badge.on)));
    expect(small.map(({ at }) => at)).toEqual([]);
  });

  // check:contrast measures the ink colors at full strength, so a faded text would pass it unseen.
  it("is never faded with an opacity", () => {
    const faded = lines.filter(({ text }) => classLists(text).some((list) => {
      const classes = list.split(/\s+/);
      return classes.some((name) => /^text-\[[\d.]+px\]$/.test(name)) && classes.some((name) => /^opacity-[1-9]\d?$/.test(name));
    }));
    expect(faded.map(({ at }) => at)).toEqual([]);
  });
});
