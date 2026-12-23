// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { Action, Group, Message } from "@/state/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

class FixtureEventSource {
  static opened: FixtureEventSource[] = [];
  onopen: (() => void) | null = null;
  onerror: (() => void) | null = null;
  onmessage: ((event: { data: string; lastEventId?: string }) => void) | null = null;
  constructor(readonly url: string) { FixtureEventSource.opened.push(this); }
  close() {}
  send(frame: object, id?: string) { this.onmessage?.({ data: JSON.stringify(frame), lastEventId: id }); }
}

const line = (id: string, text: string, extra: Partial<Message> = {}): Message => ({ id, role: "user", kind: "text", text, at: 1, ...extra });
const room = {
  id: "room", threadId: "room-thread", name: "Launch", memberIds: [], defaultResponder: { kind: "mentions" }, bulletin: "",
  unread: false, createdAt: 1,
  messages: [
    line("root", "Who checks the export numbers?", { replyCount: 2 }),
    line("aside", "Lunch at noon"),
    line("r1", "Mira can", { threadRootId: "root" }),
    { id: "r2", role: "bot", kind: "text", text: "On it", at: 2, threadRootId: "root", from: { botId: "mira", name: "Mira", color: "blue" } },
  ],
} as unknown as Group;
const posted: Array<Record<string, unknown>> = [];
let refuse = false;
const json = (body: unknown) => Promise.resolve(new Response(JSON.stringify(body)));

const { StoreProvider, useStore } = await import("@/state/store");
const { RoomThreadPill } = await import("./RoomThreadPill");
const { RoomThreadPanel } = await import("./RoomThreadPanel");

let storeDispatch: ((action: Action) => void) | undefined;
function Room() {
  const { state, dispatch } = useStore();
  storeDispatch = dispatch;
  const group = state.groups.find((candidate) => candidate.id === "room");
  if (!group) return null;
  const open = state.roomThreadRoot?.threadId === group.threadId ? state.roomThreadRoot.rootId : null;
  return createElement("div", null,
    createElement(RoomThreadPill, { threadId: group.threadId, message: group.messages[0]!, dispatch }),
    open && createElement(RoomThreadPanel, { group, rootId: open, focusRequest: state.roomThreadRoot?.focusRequest, dispatch }));
}

let host: HTMLDivElement;
let root: Root;
const settle = async () => { await act(async () => { for (let i = 0; i < 5; i++) await new Promise((resolve) => setTimeout(resolve, 0)); }); };
const panel = () => host.querySelector<HTMLElement>("[data-room-thread-panel]");
const lines = () => [...(panel()?.querySelectorAll("[data-room-thread-line]") ?? [])].map((node) => node.getAttribute("data-room-thread-line"));
const openThread = async () => { await act(async () => { host.querySelector<HTMLButtonElement>("[data-room-thread-pill]")!.click(); }); };
const type = async (value: string) => {
  const box = host.querySelector<HTMLTextAreaElement>("[data-room-thread-box]")!;
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => { setter.call(box, value); box.dispatchEvent(new Event("input", { bubbles: true })); });
};

beforeAll(async () => {
  vi.stubGlobal("EventSource", FixtureEventSource);
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
    if (path.startsWith("/api/bots?")) return json({ bots: [], groups: [room] });
    if (init?.method === "POST" && path === "/api/groups/room/messages") {
      posted.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      if (refuse) return Promise.resolve(new Response(JSON.stringify({ error: "no" }), { status: 409 }));
      return json({ ok: true, threadId: "elsewhere", queued: true, queueId: "q" });
    }
    return json({});
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => { root.render(createElement(StoreProvider, null, createElement(Room))); });
  await settle();
  FixtureEventSource.opened[0]!.send({ kind: "hello", resumed: false, cursor: "run:0" });
  await settle();
});
afterAll(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

it("opens from the pill with the first message pinned on top and only the thread's replies below", async () => {
  expect(panel()).toBeNull();
  await openThread();
  expect(panel()?.getAttribute("aria-label")).toBe("Thread");
  expect(lines()).toEqual(["root", "r1", "r2"]);
  expect(panel()!.querySelector("[data-pinned]")?.getAttribute("data-room-thread-line")).toBe("root");
  expect(panel()!.textContent).toContain("2 replies");
  expect(panel()!.textContent).toContain("Mira");
  expect(panel()!.textContent).not.toContain("Lunch at noon");
  expect(document.activeElement).toBe(host.querySelector("[data-room-thread-box]"));
});

it("sends a reply from the box into the thread and shows it there at once", async () => {
  await type("I'll check too");
  await act(async () => { host.querySelector<HTMLButtonElement>("[data-room-thread-send]")!.click(); });
  await settle();
  expect(posted).toEqual([expect.objectContaining({ text: "I'll check too", threadId: "room-thread", threadRootId: "root" })]);
  expect(host.querySelector<HTMLTextAreaElement>("[data-room-thread-box]")!.value).toBe("");
});

it("shows a sent reply in the thread before the server answers", async () => {
  posted.length = 0;
  await type("Enter sends");
  await act(async () => {
    host.querySelector("[data-room-thread-box]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  expect(lines().at(-1)).toMatch(/^optimistic-/);
  expect(panel()!.textContent).toContain("Enter sends");
  await settle();
  expect(posted).toEqual([expect.objectContaining({ text: "Enter sends", threadRootId: "root" })]);
});

it("closes with Escape and with the close button", async () => {
  await act(async () => {
    host.querySelector("[data-room-thread-box]")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
  });
  expect(panel()).toBeNull();
  expect(document.activeElement).toBe(host.querySelector("[data-room-thread-pill]"));
  await openThread();
  expect(panel()).not.toBeNull();
  await act(async () => { host.querySelector<HTMLButtonElement>("[data-room-thread-close]")!.click(); });
  expect(panel()).toBeNull();
});

it("keeps Also send to group chat off by default, and sends one reply that is also in the room when it is on", async () => {
  await openThread();
  const also = () => host.querySelector<HTMLInputElement>("[data-room-thread-also-room]")!;
  expect(also().checked).toBe(false);
  expect(also().closest("label")?.textContent).toBe("Also send to group chat");
  posted.length = 0;
  await act(async () => { also().click(); });
  await type("For everyone");
  await act(async () => { host.querySelector<HTMLButtonElement>("[data-room-thread-send]")!.click(); });
  expect(lines().at(-1)).toMatch(/^optimistic-/);
  await settle();
  expect(posted).toEqual([expect.objectContaining({ text: "For everyone", threadRootId: "root", alsoInRoom: true })]);
  expect(also().checked).toBe(false);
  await type("Thread only");
  await act(async () => { host.querySelector<HTMLButtonElement>("[data-room-thread-send]")!.click(); });
  await settle();
  expect(posted[1]).toMatchObject({ text: "Thread only", threadRootId: "root" });
  expect(posted[1]).not.toHaveProperty("alsoInRoom");
});

it("puts the cursor back in the reply box when Reply in thread asks again for the open thread", async () => {
  const { replyInThread } = await import("./RoomThreadPanel");
  host.querySelector<HTMLButtonElement>("[data-room-thread-close]")?.focus();
  expect(document.activeElement).not.toBe(host.querySelector("[data-room-thread-box]"));
  await act(async () => { replyInThread(storeDispatch!, "room-thread", { id: "root" }); });
  expect(document.activeElement).toBe(host.querySelector("[data-room-thread-box]"));
  await act(async () => { replyInThread(storeDispatch!, "room-thread", { id: "r1", threadRootId: "root" }); });
  expect(panel()?.getAttribute("data-room-thread-panel")).toBe("root");
});

it("keeps an unsent reply for its thread when the pane closes", async () => {
  await openThread();
  await type("Half a thought");
  await act(async () => { host.querySelector<HTMLButtonElement>("[data-room-thread-close]")!.click(); });
  expect(panel()).toBeNull();
  await openThread();
  expect(host.querySelector<HTMLTextAreaElement>("[data-room-thread-box]")!.value).toBe("Half a thought");
});

it("puts a reply the server refused back in the box", async () => {
  refuse = true;
  await type("Do not lose me");
  await act(async () => { host.querySelector<HTMLButtonElement>("[data-room-thread-send]")!.click(); });
  await settle();
  refuse = false;
  expect(host.querySelector<HTMLTextAreaElement>("[data-room-thread-box]")!.value).toBe("Do not lose me");
  expect(panel()!.querySelector("[data-room-thread-line^=optimistic-]:last-of-type")?.textContent ?? "").not.toContain("Do not lose me");
});

it("keeps Also send to group chat on when the reply fails, so the next try goes to both places again", async () => {
  const also = () => host.querySelector<HTMLInputElement>("[data-room-thread-also-room]")!;
  const box = () => host.querySelector<HTMLTextAreaElement>("[data-room-thread-box]")!;
  posted.length = 0;
  refuse = true;
  await act(async () => { also().click(); });
  await type("For both places");
  await act(async () => { host.querySelector<HTMLButtonElement>("[data-room-thread-send]")!.click(); });
  await settle();
  refuse = false;
  expect(box().value).toBe("For both places");
  expect(also().checked).toBe(true);
  await act(async () => { host.querySelector<HTMLButtonElement>("[data-room-thread-send]")!.click(); });
  await settle();
  expect(posted).toHaveLength(2);
  expect(posted[1]).toMatchObject({ text: "For both places", threadRootId: "root", alsoInRoom: true });
});

it("shows a failed turn and a stopped turn of the thread in the pane, with Retry, and counts neither as a reply", async () => {
  const from = { botId: "mira", name: "Mira", color: "blue" } as const;
  const { roomThreadLines } = await import("./RoomThreadPanel");
  const failed = { id: "failed", role: "bot", kind: "activity", at: 3, threadRootId: "root", from, tool: { name: "error: The model is unavailable", ok: false } } as Message;
  const stopped = { id: "stopped", role: "bot", kind: "text", at: 5, text: "The request was cancelled by the client.", threadRootId: "root", from } as Message;
  const group = { ...room, messages: [room.messages[0]!, line("ask", "Check again", { threadRootId: "root", at: 2 }), failed, line("again", "Once more", { threadRootId: "root", at: 4 }), stopped] } as Group;
  expect(roomThreadLines(group.messages, "root").replies.map(({ id }) => id)).not.toContain("failed");
  const sent: Action[] = [];
  const other = document.createElement("div");
  document.body.append(other);
  const otherRoot = createRoot(other);
  await act(async () => { otherRoot.render(createElement(StoreProvider, null, createElement(RoomThreadPanel, { group, rootId: "root", dispatch: (action: Action) => { sent.push(action); } }))); });
  expect(other.querySelector('[data-room-thread-step="failed"]')?.textContent).toContain("The model is unavailable");
  const retry = [...other.querySelectorAll('[data-room-thread-step="stopped"] button')].find((button) => button.textContent?.includes("Retry")) as HTMLButtonElement;
  await act(async () => { retry.click(); });
  expect(sent).toEqual([expect.objectContaining({ type: "sendGroup", text: "Once more", threadRootId: "root" })]);
  act(() => otherRoot.unmount());
  other.remove();
});
