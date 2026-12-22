// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Bot, Group, Message } from "@/state/store";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, bots: [] as Bot[] }, dispatch: fixture.dispatch }) };
});
vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false, reasonCode: "x", message: "" } }, ready: true }),
  useCaptionChrome: () => ({}),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => true, useReactor: () => "user" }));

const { Transcript } = await import("./GroupView");

const lead = { id: "lead", name: "Lead", color: "blue" } as Bot;
const room = {
  id: "room", threadId: "room-thread", name: "Launch", memberIds: ["lead"],
  defaultResponder: { kind: "member", botId: "lead" }, bulletin: "", unread: false, createdAt: 1, messages: [] as Message[],
} as Group;
const line = (id: string, body: string, extra: Partial<Message> = {}): Message => ({ id, role: "user", kind: "text", at: 1, text: body, ...extra });

let host: HTMLDivElement;
let root: Root;
const render = (messages: Message[], group: Group = room) => flushSync(() => root.render(createElement(Transcript, {
  group: { ...group, messages }, members: [lead], locale: "en", messages, transcript: messages, onReply: () => {},
})));
const row = (id: string) => host.querySelector(`[data-citation-source="${id}"]`)?.closest("[data-chat-row], .group") ?? null;
const opened = () => fixture.dispatch.mock.calls.map(([action]) => action).filter((action) => action.type === "selectRoomThreadRoot");

beforeEach(() => {
  vi.stubGlobal("fetch", () => Promise.resolve(new Response("{}")));
  fixture.dispatch.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("opens the thread with the reply box asked for from the hover action, also for a message with no replies yet", () => {
  render([line("first", "Who checks the numbers?")]);
  const action = row("first")!.querySelector<HTMLButtonElement>("[data-reply-in-thread]");
  expect(action?.getAttribute("aria-label")).toBe("Reply in thread");
  flushSync(() => action!.click());
  expect(opened()).toEqual([{ type: "selectRoomThreadRoot", threadId: "room-thread", rootId: "first", focusRequest: expect.any(Number) }]);
});

it("offers Reply in thread first in the right-click menu, beside Reply", () => {
  render([line("first", "Who checks the numbers?")]);
  const words = host.querySelector('[data-citation-source="first"]')!;
  flushSync(() => { words.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })); });
  const items = [...host.querySelectorAll<HTMLButtonElement>("[role=menuitem]")];
  expect(items.map((item) => item.textContent).slice(0, 2)).toEqual(["Reply in thread", "Reply"]);
  flushSync(() => items[0]!.click());
  expect(opened()).toEqual([expect.objectContaining({ rootId: "first", focusRequest: expect.any(Number) })]);
});

it("keeps a thread reply out of the room, and shows one also sent to the room with a link back to its thread", () => {
  render([
    line("root", "Who checks the numbers?", { replyCount: 2 }),
    line("quiet", "Only in the thread", { threadRootId: "root" }),
    line("shared", "Mira checks them", { threadRootId: "root", alsoInRoom: true }),
  ]);
  expect(host.textContent).not.toContain("Only in the thread");
  expect(host.textContent).toContain("Mira checks them");
  const link = host.querySelector<HTMLButtonElement>('[data-room-thread-copy="root"]');
  expect(link?.textContent).toBe("Replied in a thread");
  expect(host.querySelectorAll("[data-room-thread-copy]")).toHaveLength(1);
  flushSync(() => link!.click());
  expect(opened()).toEqual([{ type: "selectRoomThreadRoot", threadId: "room-thread", rootId: "root" }]);
  flushSync(() => row("shared")!.querySelector<HTMLButtonElement>("[data-reply-in-thread]")!.click());
  expect(opened().at(-1)).toMatchObject({ rootId: "root" });
});

it("offers no Reply in thread in a bot-to-bot channel or on a line still being sent", () => {
  render([line("first", "Hello")], { ...room, dm: true } as Group);
  expect(host.querySelector("[data-reply-in-thread]")).toBeNull();
  render([line("optimistic-1", "Sending")]);
  expect(host.querySelector("[data-reply-in-thread]")).toBeNull();
});

it("shows the replies pill as soon as a reply arrives, before the page is loaded again", () => {
  render([line("root", "Who checks the numbers?"), line("r1", "Mira can", { threadRootId: "root" })]);
  expect(host.querySelector('[data-room-thread-pill="root"]')?.textContent).toBe("1 reply");
  render([line("root", "Who checks the numbers?", { replyCount: 3 }), line("r1", "Mira can", { threadRootId: "root" })]);
  expect(host.querySelector('[data-room-thread-pill="root"]')?.textContent).toBe("3 replies");
});
