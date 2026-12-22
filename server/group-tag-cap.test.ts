import { expect, it } from "vitest";

import { GROUP_TAG_WAKE_CAP } from "../shared/group-tag-cap.ts";
import { capGroupTag, groupTagSkippedTool, newGroupTagRun } from "./group-tag-cap.ts";

const bots = Array.from({ length: 9 }, (_, at) => ({ id: `b${at + 1}`, name: `Bot ${at + 1}` }));
const ids = (members: readonly { id: string }[]) => members.map(({ id }) => id);
const none = () => false;

it("wakes the first bots in room order up to the cap, and names the rest", () => {
  const { wake, skipped } = capGroupTag(newGroupTagRun(), bots, none);
  expect(ids(wake)).toEqual(ids(bots.slice(0, GROUP_TAG_WAKE_CAP)));
  expect(ids(skipped)).toEqual(["b6", "b7", "b8", "b9"]);
  expect(groupTagSkippedTool(skipped, undefined).name).toMatch(/^notice: Bot 6, Bot 7, Bot 8, Bot 9 did not get that group tag/);
});

it("wakes a bot the reply names on top of the cap", () => {
  const { wake, skipped } = capGroupTag(newGroupTagRun(), bots, ({ id }) => id === "b1" || id === "b9");
  expect(ids(wake)).toEqual(["b1", "b2", "b3", "b4", "b5", "b6", "b9"]);
  expect(ids(skipped)).toEqual(["b7", "b8"]);
});

it("keeps one cap across the replies of a run, and tells of a skipped bot once", () => {
  const run = newGroupTagRun();
  capGroupTag(run, bots.slice(0, 4), none);
  const later = capGroupTag(run, bots.slice(2), none);
  expect(ids(later.wake)).toEqual(["b3", "b4", "b5"]);
  expect(ids(later.skipped)).toEqual(["b6", "b7", "b8", "b9"]);
  expect(capGroupTag(run, bots.slice(4), none)).toEqual({ wake: [bots[4]], skipped: [] });
});

it("does not call a bot skipped that an earlier reply named", () => {
  const run = newGroupTagRun();
  capGroupTag(run, bots, ({ id }) => id === "b9");
  expect(ids(capGroupTag(run, bots.slice(5), none).wake)).toEqual(["b9"]);
});
