import { describe, expect, it } from "vitest";

import { formatMentionGroupMembers, resolveMentionGroupChips, roomTagPeers, type GroupMentionPeer } from "./mention-groups";
import type { Bot } from "@/state/store";

const peers: GroupMentionPeer[] = [
  { id: "a", name: "Atlas", section: "Sales" },
  { id: "b", name: "Beacon", section: "Sales" },
  { id: "c", name: "Cipher", section: "Ops" },
  { id: "h", name: "HiddenBot", section: "Sales", hidden: true },
  { id: "p", name: "Ada", person: true },
];

describe("resolveMentionGroupChips", () => {
  it("counts active bots for @room, @all, and @everyone excluding hidden bots and people", () => {
    for (const tag of ["@room", "@all", "@everyone"]) {
      const chips = resolveMentionGroupChips(`hello ${tag}`, peers, "room");
      expect(chips).toEqual([
        { tag, label: tag.slice(1), count: 3, members: ["Atlas", "Beacon", "Cipher"] },
      ]);
      expect(formatMentionGroupMembers(chips[0]!)).toBe(`${tag} (3): Atlas, Beacon, Cipher`);
    }
  });

  it("counts only active bots in a tagged department and deduplicates repeated tags", () => {
    const chips = resolveMentionGroupChips("@Sales please sync with @sales and @Ops", peers, "room");
    expect(chips).toEqual([
      { tag: "@Sales", label: "Sales", count: 2, members: ["Atlas", "Beacon"] },
      { tag: "@Ops", label: "Ops", count: 1, members: ["Cipher"] },
    ]);
  });

  it("ignores group mentions when everyone is disabled or when a peer shares the tag name", () => {
    expect(resolveMentionGroupChips("@room @Sales", peers, false)).toEqual([]);
    const withRoomBot: GroupMentionPeer[] = [...peers, { id: "r", name: "room" }];
    expect(resolveMentionGroupChips("@room", withRoomBot, "room")).toEqual([]);
  });

  it("lets a longer bot name win over a department tag", () => {
    const withOpsLead: GroupMentionPeer[] = [...peers, { id: "ol", name: "Ops Lead" }];
    expect(resolveMentionGroupChips("@Ops Lead hi", withOpsLead, "room")).toEqual([]);
  });

  it("lets a department starting with a whole-room tag win over @all", () => {
    const withAllHands: GroupMentionPeer[] = [
      { id: "a", name: "Atlas", section: "All Hands" },
      { id: "b", name: "Beacon", section: "Sales" },
    ];
    expect(resolveMentionGroupChips("@All Hands hi", withAllHands, "room")).toEqual([
      { tag: "@All Hands", label: "All Hands", count: 1, members: ["Atlas"] },
    ]);
  });

  it("counts a named group's bots, and marks its name without adding it to the whole-room count", () => {
    const members = [{ id: "a", name: "Atlas" }, { id: "b", name: "Beacon", section: "Sales" }] as Bot[];
    const group = { mentionGroups: [{ name: "Reviewers", memberIds: ["b", "gone"] }] };
    const tags = roomTagPeers(group, members);
    expect(tags).toEqual([{ name: "Sales" }, { name: "Reviewers", groupMemberIds: ["b"] }]);
    const gone = roomTagPeers({ mentionGroups: [{ name: "All reviewers", memberIds: ["gone"] }] }, members);
    expect(resolveMentionGroupChips("@All reviewers go", [...members, ...gone], "room")).toEqual([{ tag: "@All reviewers", label: "All reviewers", count: 0, members: [] }]);
    expect(roomTagPeers({ ...group, dm: true }, members)).toEqual([]);
    expect(resolveMentionGroupChips("@reviewers and @room", [...members, ...tags], "room")).toEqual([
      { tag: "@Reviewers", label: "Reviewers", count: 1, members: ["Beacon"] },
      { tag: "@room", label: "room", count: 2, members: ["Atlas", "Beacon"] },
    ]);
  });
});
