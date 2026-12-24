import { describe, expect, it } from "vitest";

import { VisibleSet } from "./bot-visibility.ts";
import { isRoomContextMessage } from "./host/room-transcript.ts";
import { groupSkipNotice, groupTagSkips } from "./room-group-skips.ts";

const crew = [
  { id: "ann", name: "Ann", section: "Operations" },
  { id: "bee", name: "Bee", section: "Operations" },
  { id: "cy", name: "Cy", section: "Writing" },
  { id: "dot", name: "Dot", section: "Operations", hidden: true },
  { id: "old", name: "Old", section: "Archive team", hidden: true },
];
const skips = (text: string, held: string[] = [], paused: string[] = []) =>
  groupTagSkips(text, crew, ({ id }) => held.includes(id), ({ id }) => paused.includes(id)).map(({ id, reason }) => `${id}:${reason}`);

describe("groupTagSkips", () => {
  it("names the skipped members of a tagged group", () => {
    const groups = [{ name: "Reviewers", memberIds: ["ann", "cy", "old"] }];
    expect(groupTagSkips("@Reviewers hi", crew, ({ id }) => id === "cy", () => false, groups).map(({ id, reason }) => `${id}:${reason}`)).toEqual(["cy:held", "old:archived"]);
  });

  it("names each member a whole-room tag does not wake, with the reason", () => {
    for (const tag of ["@room", "@all", "@everyone"]) {
      expect(skips(`${tag} hi`, ["bee"], ["cy"]), tag).toEqual(["bee:held", "cy:paused", "dot:archived", "old:archived"]);
    }
  });

  it("names only the members of the tagged department, also when all of them are archived", () => {
    expect(skips("@Operations hi", ["bee"], ["cy"])).toEqual(["bee:held", "dot:archived"]);
    expect(skips("@Archive team hi")).toEqual(["old:archived"]);
  });

  it("says nothing without a group tag, without a skip, or for a stop command", () => {
    expect(skips("@Bee and Dot, hi", ["bee"])).toEqual([]);
    expect(skips("@Writing hi")).toEqual([]);
    expect(skips("@room stop", ["ann", "bee", "cy"])).toEqual([]);
  });

  it("reports a bot that is paused and stopped as paused, since a mention cannot bring it back", () => {
    expect(skips("@Operations hi", ["bee"], ["bee"])).toEqual(["bee:paused", "dot:archived"]);
  });
});

describe("groupSkipNotice", () => {
  const skipped = [{ id: "bee", name: "Bee", reason: "held" as const }, { id: "dot", name: "Dot", reason: "archived" as const }, { id: "old", name: "Old", reason: "archived" as const }];

  it("is one line that groups the names by reason", () => {
    expect(groupSkipNotice(skipped).tool).toEqual({ name: "notice: Skipped by the group mention: Dot, Old (archived); Bee (stopped in this room).", ok: true });
  });

  it("is no line that a bot reads in the room's conversation", () => {
    expect(isRoomContextMessage(groupSkipNotice(skipped))).toBe(false);
  });

  it("stays out of reach of a person who may not see an archived member: the room itself is hidden from them", () => {
    const bots = [{ id: "ann", threadId: "t-ann" }, { id: "dot", threadId: "t-dot", hidden: true, visibility: { people: ["ana@example.com"] } }];
    const room = { id: "room", threadId: "t-room", memberIds: ["ann", "dot"] };
    const sees = (email: string) => new VisibleSet(bots, [room], { kind: "member", email }).thread("t-room");
    expect(sees("ana@example.com")).toBe(true);
    expect(sees("bob@example.com")).toBe(false);
  });
});
