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

/** Files with another name whose text also shows in the sidebar. */
const SHARED = ["BulkSelectBar.tsx", "CloudRoomCard.tsx", "DesktopWorkspaceSwitcher.tsx", "PinnedCircleThreads.tsx", "SearchResults.tsx", "TeamOwner.tsx"];

const lines = [...readdirSync(here).filter((file) => /^Sidebar\w*\.tsx$/.test(file)), ...SHARED]
  .flatMap((file) => readFileSync(join(here, file), "utf8").split("\n").map((text, index) => ({ file, text, at: `${file}:${index + 1}` })));

/** Not text to read: a row in mid-drag, a control that is off, or a decoration. */
const MAY_FADE = /\bdragging && "opacity-|disabled \? "|!tickable && "|data-app-faces=""/;

describe("sidebar text", () => {
  it("is at least 12px, except the marks on icons and avatars", () => {
    const small = lines.filter(({ file, text }) =>
      [...text.matchAll(/(?<![\w-])text-\[([\d.]+)px\]/g)].some(([, px]) => Number(px) < MIN_PX)
      && !BADGES.some((badge) => badge.file === file && text.includes(badge.on)));
    expect(small.map(({ at }) => at)).toEqual([]);
  });

  // check:contrast measures the ink colors at full strength, so a faded text would pass it unseen.
  it("is not faded with an opacity while it can be read or used", () => {
    const faded = lines.filter(({ text }) => /(?<=["`\s])opacity-[1-9]\d?(?=["`\s])/.test(text) && !MAY_FADE.test(text));
    expect(faded.map(({ at }) => at)).toEqual([]);
  });
});
