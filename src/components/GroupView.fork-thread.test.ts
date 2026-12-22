// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot, Group, Message } from "@/state/store";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), roomThreadRoot: { threadId: "fork-thread", rootId: "first" } }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, bots: [] as Bot[], roomThreadRoot: fixture.roomThreadRoot }, dispatch: fixture.dispatch }) };
});
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => false, readAdvancedMode: () => false, setAdvancedMode: vi.fn() }));
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false, reasonCode: "x", message: "" } }, ready: true }),
  useCaptionChrome: () => ({}),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

const { GroupView } = await import("./GroupView");

const room: Group = {
  id: "room", threadId: "room-thread", name: "Launch", memberIds: [], defaultResponder: { kind: "mentions" },
  bulletin: "", unread: false, createdAt: 1, setupCompletedAt: 1, messages: [],
};

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn(() => new Promise(() => {})));
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("opens a thread in the side pane of a forked group chat, only for that fork's own thread", () => {
  const first: Message = { id: "first", role: "user", kind: "text", at: 1, text: "Who checks the numbers?" };
  flushSync(() => root.render(createElement(GroupView, { group: { ...room, threadId: "fork-thread", messages: [first] }, inForkPanel: true })));
  expect(host.querySelector('[data-room-thread-panel="first"] [data-room-thread-line="first"]')?.textContent).toContain("Who checks the numbers?");
  flushSync(() => root.render(createElement(GroupView, { group: { ...room, messages: [first] }, inForkPanel: true })));
  expect(host.querySelector("[data-room-thread-panel]")).toBeNull();
});
