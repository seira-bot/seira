import { describe, expect, it } from "vitest";

import { nameChats, usageChat, type UsageChatStore } from "./usage-chats.ts";
import { summarizeUsage, type UsageRow } from "./usage-ledger.ts";

const store: UsageChatStore = {
  bots: [
    { id: "b1", name: "Scout", threadId: "main-1", tasks: [
      { threadId: "main-1", title: "" },
      { threadId: "t-crm", title: "Tidy the CRM" },
      { threadId: "t-old", title: "Old plan", trashedAt: 1 },
      { threadId: "t-long", title: `Plan ${"very ".repeat(60)}long` },
    ] },
    { id: "helper", name: "Helper", threadId: "h-1", hidden: true },
  ],
  groups: [{ id: "g1", name: "Launch room", threadId: "room-1", tasks: [{ threadId: "room-2", title: "Pricing page" }] }],
};

const row = (threadId: string, botName: string, input: number): UsageRow => ({
  at: "2026-12-16T09:00:00.000Z", botId: botName.toLowerCase(), botName, threadId, instanceId: "claude", driverKind: "claudeAgent", model: "claude-sonnet-5",
  input, output: 0, cachedInput: 0, costUsd: input / 1_000_000, trigger: { kind: "owner" },
});

describe("the chats Spending lists", () => {
  it("names a chat as the sidebar does, with the bot or room it opens on", () => {
    expect(usageChat(store, "t-crm")).toEqual({ ownerId: "b1", ownerName: "Scout", title: "Tidy the CRM" });
    expect(usageChat(store, "main-1"), "a chat with no title yet goes by its bot").toEqual({ ownerId: "b1", ownerName: "Scout", title: "Scout" });
    expect(usageChat(store, "room-2")).toEqual({ ownerId: "g1", ownerName: "Launch room", title: "Pricing page" });
    expect(usageChat(store, "room-1")).toEqual({ ownerId: "g1", ownerName: "Launch room", title: "Launch room" });
    expect(usageChat(store, "t-long")!.title, "clipped like a run's title").toHaveLength(140);
  });

  it("names nothing in the Trash, deleted, of a hidden bot, or private", () => {
    for (const threadId of ["t-old", "gone", "h-1", ""]) expect(usageChat(store, threadId), threadId).toBeNull();
  });

  it("groups usage per chat, most cost first, and names only the chats this viewer may open", () => {
    const { groups } = summarizeUsage([row("t-crm", "Scout", 300), row("t-crm", "Scout", 500), row("room-2", "Pixel", 2_000), row("", "Scout", 100), row("gone", "Scout", 50)], "thread");
    expect(groups.map((group) => [group.key, group.label, group.turns])).toEqual([
      ["thread:room-2", "Pixel", 1], ["thread:t-crm", "Scout", 2], ["thread:", "Scout", 1], ["thread:gone", "Scout", 1],
    ]);
    const named = nameChats(groups, (threadId) => usageChat(store, threadId), (threadId) => threadId !== "room-2");
    expect(named.map((group) => group.chat?.title ?? null)).toEqual([null, "Tidy the CRM", null, null]);
  });
});
