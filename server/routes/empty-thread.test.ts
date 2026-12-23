import { describe, expect, it } from "vitest";
import { threadIsDisposable } from "./empty-thread.ts";

const idle = { messages: 0, busy: false, queued: false };
const fresh = { title: "New thread" };

describe("threadIsDisposable", () => {
  it("accepts an untouched untitled thread, also with a title older versions stored", () => {
    expect(threadIsDisposable(fresh, idle)).toBe(true);
    expect(threadIsDisposable({ title: "New task" }, idle)).toBe(true);
  });

  it.each([
    ["has messages", fresh, { ...idle, messages: 1 }],
    ["is running", fresh, { ...idle, busy: true }],
    ["has a queued send", fresh, { ...idle, queued: true }],
    ["was renamed", { title: "Pricing" }, idle],
    ["was named from its first message", { ...fresh, titleFromFirstMessage: true as const }, idle],
    ["is archived", { ...fresh, archivedAt: 5 }, idle],
    ["is pinned", { ...fresh, pinned: true }, idle],
    ["belongs to a routine run", { ...fresh, routineRunId: "run" }, idle],
    ["was opened by a bot", { ...fresh, openedBy: { botId: "x" } }, idle],
    ["was closed", { ...fresh, closedBy: { botId: "x" } }, idle],
    ["is shared", { ...fresh, shared: true as const }, idle],
    ["is shared with a person", { ...fresh, sharedWith: { name: "Ada" } }, idle],
    ["is the shared chat", { ...fresh, sharedChat: true as const }, idle],
    ["got outside work", { ...fresh, outside: true as const }, idle],
    ["was opened through the bot API", { ...fresh, botApi: true as const }, idle],
    ["belongs to a WhatsApp chat", { ...fresh, whatsapp: true as const }, idle],
  ])("refuses a thread that %s", (_name, thread, state) => {
    expect(threadIsDisposable(thread, state)).toBe(false);
  });
});
