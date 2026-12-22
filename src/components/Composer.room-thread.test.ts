// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot, Group, Message } from "@/state/store";
import { restoreComposerDraft } from "@/lib/drafts";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, bots: [scout] }, dispatch: fixture.dispatch }) };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/use-mention-tools", () => ({ useMentionTools: () => [] }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("./CallView", () => ({ CallButton: () => null }));
vi.mock("./GroupCallView", () => ({ GroupCallButton: () => null }));

import { Composer } from "./Composer";

const scout: Bot = {
  id: "scout", threadId: "scout-thread", name: "Scout", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [], modelSelection: { instanceId: "fixture", model: "fake" },
};
const room: Group = {
  id: "room", threadId: "room-thread", name: "Launch", memberIds: [scout.id],
  defaultResponder: { kind: "member", botId: scout.id }, bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, messages: [],
};
const draft = `group:${room.id}:${room.threadId}`;
const line = (id: string, extra: Partial<Message> = {}): Message => ({ id, role: "user", kind: "text", at: 1, text: "Who checks?", ...extra });

let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.stubGlobal("fetch", () => Promise.resolve(new Response("{}")));
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  restoreComposerDraft(draft, { text: "", attachments: [] });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
  restoreComposerDraft(draft, { text: "", attachments: [] });
  vi.clearAllMocks();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const replyWith = (replyTo: Message) => {
  flushSync(() => root.render(createElement(Composer, { group: room, members: [scout], replyTo, onConsumeReply: () => {} })));
  flushSync(() => restoreComposerDraft(draft, { text: "Me", attachments: [] }));
  flushSync(() => container.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  return fixture.dispatch.mock.calls.map(([action]) => action);
};

it("sends Reply to message into the message's thread once it has a reply, and opens that thread", () => {
  const actions = replyWith(line("root", { replyCount: 1 }));
  expect(actions).toContainEqual(expect.objectContaining({ type: "sendGroup", text: "Me", replyToId: "root", threadRootId: "root" }));
  expect(actions).toContainEqual({ type: "selectRoomThreadRoot", threadId: "room-thread", rootId: "root" });
});

it("keeps Reply to message in the room for a message without replies", () => {
  const actions = replyWith(line("root"));
  const send = actions.find((action) => action.type === "sendGroup");
  expect(send).toMatchObject({ replyToId: "root" });
  expect(send).not.toHaveProperty("threadRootId");
  expect(actions.some((action) => action.type === "selectRoomThreadRoot")).toBe(false);
});
