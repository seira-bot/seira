import { describe, expect, it } from "vitest";

import { mentionGroupsPatch } from "./room-mention-groups.ts";
import { followRoomMentions, type RoomFollowPorts } from "./host/bot-link-rooms.ts";
import { pruneRoomHolds, roomResponders, type BotRecord } from "./store.ts";

const members = [{ id: "ann", name: "Ann" }, { id: "bee", name: "Bee" }];
const patch = (mentionGroups: unknown, room: Parameters<typeof mentionGroupsPatch>[1] = {}) => mentionGroupsPatch({ mentionGroups }, room, members, ["Operations"]);

describe("mentionGroupsPatch", () => {
  it("takes the whole list, with clean names and each bot once", () => {
    expect(mentionGroupsPatch({ name: "Desk" }, {}, members, [])).toEqual({});
    expect(patch([])).toEqual({ mentionGroups: [] });
    expect(patch([{ name: " @Night   shift ", memberIds: ["bee", "bee"] }, { name: "Empty", memberIds: [], extra: 1 }]))
      .toEqual({ mentionGroups: [{ name: "Night shift", memberIds: ["bee"] }, { name: "Empty", memberIds: [] }] });
  });

  it("refuses a bot that is not in the room", () => {
    expect(() => patch([{ name: "Night", memberIds: ["ann", "outsider"] }])).toThrow("only have bots of this room");
  });

  it("refuses names that mean something else", () => {
    for (const [name, line] of [["Room", "already means"], ["operations", "department"], ["ANN", "bot in this room"], ["", "needs a name"], ["a@b", "must not contain @"]]) {
      expect(() => patch([{ name, memberIds: ["ann"] }]), name).toThrow(line);
    }
    expect(() => patch([{ name: "Night", memberIds: ["ann"] }, { name: "night", memberIds: ["bee"] }])).toThrow("already has a group");
  });

  it("lets a stored name stay when a bot takes it later, so other groups can still change", () => {
    const stored = [{ name: "Ann", memberIds: ["bee"] }];
    expect(patch([...stored, { name: "Night", memberIds: ["ann"] }], { mentionGroups: stored }).mentionGroups).toHaveLength(2);
    expect(() => patch([...stored, ...stored], { mentionGroups: stored })).toThrow("already has a group");
  });

  it("refuses other shapes, too many groups and a direct-message channel", () => {
    for (const value of [null, {}, "x", [null], [{ name: "A" }], [{ name: 1, memberIds: [] }], [{ name: "A", memberIds: [1] }]]) expect(() => patch(value)).toThrow();
    expect(() => patch(Array.from({ length: 21 }, (_, i) => ({ name: `G${i}`, memberIds: [] })))).toThrow("at most 20 groups");
    expect(() => patch([], { dm: true })).toThrow("direct-message channels");
  });
});

it("takes a bot that left the room out of its groups", () => {
  const room = { memberIds: ["ann"], mentionGroups: [{ name: "Night", memberIds: ["ann", "bee"] }, { name: "Day", memberIds: ["bee"] }] };
  pruneRoomHolds(room);
  expect(room.mentionGroups).toEqual([{ name: "Night", memberIds: ["ann"] }, { name: "Day", memberIds: [] }]);
});

it("lets a far member's answer reach a group of that room", async () => {
  const bots = ["Far", "Ann", "Bee"].map((name) => ({ id: name.toLowerCase(), name }) as BotRecord);
  const ran: string[] = [];
  const queue = new Map<string, Promise<void>>();
  const ports: RoomFollowPorts<{ cancelled: boolean }> = {
    members: () => bots,
    mentioned: (text, members, groupId) => roomResponders(text, members, { kind: "mentions" }, [], groupId === "desk" ? [{ name: "Night", memberIds: ["bee"] }] : []),
    begin: () => ({ cancelled: false }), finish: () => {}, queue, wait: async () => "run",
    run: async (_groupId, _threadId, botId) => { ran.push(botId); return true; },
  };
  followRoomMentions(ports)("desk", "thread", bots[0]!, "@Night please check", 0);
  await queue.get("thread");
  expect(ran).toEqual(["bee"]);
});
