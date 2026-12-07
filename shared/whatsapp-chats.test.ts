import { describe, expect, it } from "vitest";

import { chatMatches, chatTimeLabel, inboxEntries, messageParts, type WhatsAppChatView } from "./whatsapp-chats";

type OpenChat = Extract<WhatsAppChatView, { private: false }>;

const chat = (id: string, over: Partial<OpenChat> = {}): WhatsAppChatView => ({
  id,
  numberId: "n1",
  kind: "direct",
  name: id,
  preview: "",
  at: 0,
  unread: 0,
  waiting: false,
  private: false,
  ...over,
});

describe("chatMatches", () => {
  it("keeps each chip to its own chats", () => {
    const direct = chat("d", { waiting: true });
    const group = chat("g", { kind: "group" });
    const channel = chat("c", { kind: "channel" });
    expect([direct, group, channel].filter((item) => chatMatches(item, "all"))).toHaveLength(3);
    expect([direct, group, channel].filter((item) => chatMatches(item, "waiting"))).toEqual([direct]);
    expect([direct, group, channel].filter((item) => chatMatches(item, "groups"))).toEqual([group]);
    expect([direct, group, channel].filter((item) => chatMatches(item, "channels"))).toEqual([channel]);
  });
});

describe("inboxEntries", () => {
  it("lists the newest chat first", () => {
    const entries = inboxEntries([chat("old", { at: 1 }), chat("new", { at: 9 })], "all");
    expect(entries.map((entry) => (entry.type === "chat" ? entry.chat.id : entry.name))).toEqual(["new", "old"]);
  });

  it("folds the groups of one community into one folder at the place of its newest chat", () => {
    const entries = inboxEntries(
      [
        chat("a", { kind: "group", community: "Square", at: 9, unread: 1 }),
        chat("solo", { at: 5 }),
        chat("b", { kind: "group", community: "Square", at: 2, unread: 2, waiting: true }),
      ],
      "all",
    );
    expect(entries).toHaveLength(2);
    const [folder, solo] = entries;
    expect(folder).toMatchObject({ type: "community", name: "Square", unread: 3, waiting: true });
    expect(folder?.type === "community" && folder.chats.map((item) => item.id)).toEqual(["a", "b"]);
    expect(solo).toMatchObject({ type: "chat" });
  });

  it("leaves out a folder with no matching chat and keeps a channel out of a folder", () => {
    const chats = [chat("g", { kind: "group", community: "Square" }), chat("c", { kind: "channel", community: "Square" })];
    expect(inboxEntries(chats, "waiting")).toEqual([]);
    const channels = inboxEntries(chats, "channels");
    expect(channels).toHaveLength(1);
    expect(channels[0]).toMatchObject({ type: "chat" });
  });
});

describe("chatTimeLabel", () => {
  it("shows the time for today and the date for another day", () => {
    const now = new Date(2026, 11, 5, 15, 0).getTime();
    const clock = () => "clock";
    const date = () => "date";
    expect(chatTimeLabel(new Date(2026, 11, 5, 8, 0).getTime(), now, clock, date)).toBe("clock");
    expect(chatTimeLabel(new Date(2026, 11, 4, 23, 0).getTime(), now, clock, date)).toBe("date");
  });
});

describe("messageParts", () => {
  it("marks each mention and keeps the rest in order", () => {
    expect(messageParts("Hi @Rhea and @Kiri, thanks", ["Rhea", "Kiri"])).toEqual([
      { text: "Hi ", mention: false },
      { text: "@Rhea", mention: true },
      { text: " and ", mention: false },
      { text: "@Kiri", mention: true },
      { text: ", thanks", mention: false },
    ]);
  });

  it("returns the text as one part when nobody is mentioned or the name is not in it", () => {
    expect(messageParts("Hello", [])).toEqual([{ text: "Hello", mention: false }]);
    expect(messageParts("Hello", ["Rhea"])).toEqual([{ text: "Hello", mention: false }]);
  });
});
