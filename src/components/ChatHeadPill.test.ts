import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { expect, it, vi } from "vitest";

import { initialState, StoreContext, type AppState, type Bot } from "@/state/store";
import { ChatHeadPill, type ChatHeadPrivacy } from "./ChatHeadPill";

const bot = (threadId: string, title = "New thread"): Bot => ({
  id: "rooms", threadId, mainThreadId: "main", name: "Rooms", title: "", description: "", notifications: true, color: "green", unread: false,
  modelSelection: { instanceId: "claude", model: "test" }, messages: [],
  tasks: [{ threadId: "main", title: "Shared chat", createdAt: 1 }, { threadId: "own", title, createdAt: 2 }],
} as unknown as Bot);
const pill = (of: Bot, privacy: ChatHeadPrivacy) => renderToStaticMarkup(createElement(StoreContext.Provider,
  { value: { state: { ...initialState } as AppState, dispatch: vi.fn(), flushBotPatches: vi.fn(), refreshInstances: vi.fn(), refreshModels: vi.fn() } as never },
  createElement(ChatHeadPill, { bot: of, avatar: { state: "idle", motion: "none", motionKey: 0, animated: false } as never, privacy, onToggle: vi.fn() })));

it("names the open thread beside the bot, so the person knows where they are", () => {
  expect(pill(bot("main"), { kind: "shared", team: "Acme" })).toContain("Shared chat");
  expect(pill(bot("main"), null)).toContain("Shared chat");
});

it("shows a private chat's own title, and a thread with none as New thread", () => {
  expect(pill(bot("main"), null)).not.toContain("Shared chat");
  expect(pill(bot("own", "Quarter numbers"), { kind: "private" })).toContain("Quarter numbers");
  expect(pill(bot("own"), { kind: "private" })).toContain("New thread");
});

it("calls the main thread of a shared chat Shared chat while it has no title", () => {
  const untitled = { ...bot("main"), tasks: [{ threadId: "main", title: "New thread", createdAt: 1 }] } as Bot;
  expect(pill(untitled, { kind: "shared", team: "Acme" })).toContain(">Shared chat<");
  expect(pill(untitled, null)).toContain(">New thread<");
});

it("keeps the name and the title as two buttons, and the name button says nothing about the thread", () => {
  const markup = pill(bot("own", "Quarter numbers"), null);
  const buttons = markup.match(/<button[^>]*>/g)!;
  expect(buttons.filter((button) => button.includes("data-chathead-pill"))).toHaveLength(1);
  expect(buttons.filter((button) => button.includes("data-thread-chip"))).toHaveLength(1);
  expect(markup.match(/<button[^>]*data-chathead-pill[^>]*>/)![0]).toContain('aria-label="Open Rooms&#x27;s profile"');
});

it("always shows the chevron, so the pill reads as a button", () => {
  const chevron = pill(bot("main"), null).match(/<svg[^>]*data-chathead-chevron[^>]*>/)![0];
  const classes = chevron.match(/class="([^"]*)"/)![1]!.split(" ");
  expect(classes).not.toContain("opacity-0");
  expect(classes).not.toContain("w-0");
});

it("clips its own content, so a squeezed pill never paints its avatar over the controls beside it", () => {
  const button = pill(bot("main"), null).match(/<button[^>]*>/)![0];
  expect(button.match(/class="([^"]*)"/)![1]!.split(" ")).toEqual(expect.arrayContaining(["min-w-0", "overflow-hidden"]));
});
