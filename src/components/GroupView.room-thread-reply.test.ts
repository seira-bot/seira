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

it("offers Reply in thread as the only reply in the right-click menu", () => {
  render([line("first", "Who checks the numbers?")]);
  const words = host.querySelector('[data-citation-source="first"]')!;
  flushSync(() => { words.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 5, clientY: 5 })); });
  const items = [...host.querySelectorAll<HTMLButtonElement>("[role=menuitem]")];
  expect(items.map((item) => item.textContent).slice(0, 2)).toEqual(["Reply in thread", "Copy message"]);
  expect(items.map((item) => item.textContent)).not.toContain("Reply");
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
  expect(link?.textContent).toBe("Replied in thread to You");
  expect(host.querySelectorAll("[data-room-thread-copy]")).toHaveLength(1);
  flushSync(() => link!.click());
  expect(opened()).toEqual([{ type: "selectRoomThreadRoot", threadId: "room-thread", rootId: "root" }]);
  flushSync(() => row("shared")!.querySelector<HTMLButtonElement>("[data-reply-in-thread]")!.click());
  expect(opened().at(-1)).toMatchObject({ rootId: "root" });
});

it("names no author on a copy whose thread starts before the loaded page", () => {
  render([line("shared", "Mira checks them", { threadRootId: "older", alsoInRoom: true })]);
  expect(host.querySelector("[data-room-thread-copy]")?.textContent).toBe("Replied in a thread");
});

it("keeps the quote of an older reply, with a click that goes to the original", () => {
  render([line("first", "Who checks the numbers?"), line("quoting", "Mira does", { replyToId: "first" })]);
  const quote = row("quoting")!.querySelector("[data-reply-quote]")!;
  expect(quote.textContent).toContain("Who checks the numbers?");
  flushSync(() => quote.querySelector("button")!.click());
  expect(fixture.dispatch).toHaveBeenCalledWith({ type: "focusMessage", threadId: "room-thread", messageId: "first" });
  flushSync(() => row("quoting")!.querySelector<HTMLButtonElement>("[data-reply-in-thread]")!.click());
  expect(opened()).toEqual([expect.objectContaining({ rootId: "quoting" })]);
});

it("opens the thread from a quote of a reply that the room does not show", () => {
  render([line("root", "Who checks?"), line("quiet", "Only in the thread", { threadRootId: "root" }), line("shared", "Agreed", { threadRootId: "root", alsoInRoom: true, replyToId: "quiet" })]);
  flushSync(() => row("shared")!.querySelector<HTMLButtonElement>("[data-reply-quote] button")!.click());
  expect(opened()).toEqual([{ type: "selectRoomThreadRoot", threadId: "room-thread", rootId: "root" }]);
});

it("shows an older reply without a quote when the original is deleted or not loaded", () => {
  render([line("quoting", "Mira does", { replyToId: "gone" })]);
  expect(host.textContent).toContain("Mira does");
  expect(host.querySelector("[data-reply-quote]")).toBeNull();
});

it("keeps Reply in a bot-to-bot channel, which has no threads", () => {
  const onReply = vi.fn();
  const messages = [line("first", "Hello")];
  flushSync(() => root.render(createElement(Transcript, {
    group: { ...room, dm: true, messages } as Group, members: [lead], locale: "en", messages, transcript: messages, onReply,
  })));
  expect(host.querySelector("[data-reply-in-thread]")).toBeNull();
  flushSync(() => host.querySelector<HTMLButtonElement>('[aria-label="Reply to message"]')!.click());
  expect(onReply).toHaveBeenCalledWith(messages[0]);
});

it("offers no Reply in thread on a line still being sent", () => {
  render([line("optimistic-1", "Sending")]);
  expect(host.querySelector("[data-reply-in-thread]")).toBeNull();
});

it("shows the replies pill as soon as a reply arrives, before the page is loaded again", () => {
  render([line("root", "Who checks the numbers?"), line("r1", "Mira can", { threadRootId: "root" })]);
  expect(host.querySelector('[data-room-thread-pill="root"]')?.textContent).toBe("1 reply");
  render([line("root", "Who checks the numbers?", { replyCount: 3 }), line("r1", "Mira can", { threadRootId: "root" })]);
  expect(host.querySelector('[data-room-thread-pill="root"]')?.textContent).toBe("3 replies");
});
