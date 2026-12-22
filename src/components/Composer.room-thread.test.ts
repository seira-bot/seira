// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot, Group } from "@/state/store";
import { restoreComposerDraft } from "@/lib/drafts";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), roomThreadRoot: null as { threadId: string; rootId: string } | null }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, bots: [scout], roomThreadRoot: fixture.roomThreadRoot }, dispatch: fixture.dispatch }) };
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

it("sends what is typed in the group chat's message box to the group chat, also while a thread is open", () => {
  fixture.roomThreadRoot = { threadId: room.threadId, rootId: "root" };
  flushSync(() => root.render(createElement(Composer, { group: room, members: [scout] })));
  flushSync(() => restoreComposerDraft(draft, { text: "For everyone", attachments: [] }));
  flushSync(() => container.querySelector("textarea")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })));
  const send = fixture.dispatch.mock.calls.map(([action]) => action).find((action) => action.type === "sendGroup");
  expect(send).toMatchObject({ text: "For everyone", threadId: "room-thread" });
  expect(send.replyToId).toBeUndefined();
  expect(send).not.toHaveProperty("threadRootId");
});
