// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { NotificationLogEntry } from "../../shared/notification";
import type { Action, Bot, Group, Message } from "@/state/store";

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
const bot = (id: string, name: string, title: string): Bot => ({
  id, threadId: `${id}-thread`, name, title, description: "", color: "blue", notifications: false, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "fixture", model: "fake" },
});
const bots = [bot("mira", "Mira", "Support"), bot("quill-analyst", "Quill", "Analyst"), bot("quill-editor", "Quill", "Editor")];
const room = {
  id: "room", threadId: "room-thread", name: "Launch", memberIds: bots.map(({ id }) => id), defaultResponder: { kind: "mentions" }, bulletin: "",
  unread: false, createdAt: 1,
  messages: [
    line("root", "Who checks the export numbers?", { replyCount: 2 }),
    line("aside", "Lunch at noon"),
    line("r1", "Mira can", { threadRootId: "root" }),
    { id: "r2", role: "bot", kind: "text", text: "On it", at: 2, threadRootId: "root", from: { botId: "mira", name: "Mira", color: "blue" } },
  ],
} as unknown as Group;
let upload: Promise<void> | undefined;
const posted: Array<Record<string, unknown>> = [];
let refuse = false;
const reads: string[] = [];
let older: (() => Promise<Response>) | undefined;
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
    open && createElement(RoomThreadPanel, { group, members: state.bots, rootId: open, focusRequest: state.roomThreadRoot?.focusRequest, dispatch }));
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
    if (path.startsWith("/api/bots?")) return json({ bots, groups: [room] });
    if (path.startsWith("/api/files")) return (upload ?? Promise.resolve()).then(() => json({ path: "/uploads/plan.pdf" }));
    if (path.startsWith("/api/attachments?")) return json({ path: "/uploads/chart.png", mime: "image/png", bytes: 3 });
    if (init?.method === "POST" && path === "/api/groups/room/messages") {
      posted.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      if (refuse) return Promise.resolve(new Response(JSON.stringify({ error: "no" }), { status: 409 }));
      return json({ ok: true, threadId: "elsewhere", queued: true, queueId: "q" });
    }
    if (path.startsWith("/api/notifications/")) { reads.push(path); return json({ ok: true }); }
    if (path.startsWith("/api/threads/room-thread/messages?") && older) return older();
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

it("reads what was sent to the person about this thread while it is open and in front, and nothing else", async () => {
  const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
  const reply = (id: string, threadRootId: string) => ({ id, kind: "thread-reply", at: 5, read: false, botId: "mira", botName: "Mira", threadId: "room-thread", threadRootId, title: "Mira replied", body: "On it" }) as NotificationLogEntry;
  await act(async () => { storeDispatch!({ type: "notificationReceived", entry: reply("this", "root") }); storeDispatch!({ type: "notificationReceived", entry: reply("other", "another-root") }); });
  await settle();
  expect(reads).toEqual([]);
  focus.mockReturnValue(true);
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  await settle();
  expect(reads).toEqual(["/api/notifications/this/read"]);
  focus.mockRestore();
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

const box = () => host.querySelector<HTMLTextAreaElement>("[data-room-thread-box]")!;
const sendReply = async () => { await act(async () => { host.querySelector<HTMLButtonElement>("[data-room-thread-send]")!.click(); }); await settle(); };
const plan = () => [new File(["%PDF"], "plan.pdf", { type: "application/pdf" })];
const attach = async (files: File[]) => {
  const picker = panel()!.querySelector<HTMLInputElement>('input[type="file"]')!;
  Object.defineProperty(picker, "files", { configurable: true, value: files });
  await act(async () => { picker.dispatchEvent(new Event("change", { bubbles: true })); });
  await settle();
};
const attachPlan = () => attach(plan());
const enter = async () => { await act(async () => { box().dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); }); await settle(); };
const chips = () => panel()!.querySelectorAll('[aria-label="Remove file"]').length;
const pickQuillEditor = async () => {
  await type("@Qu");
  const rows = [...panel()!.querySelectorAll<HTMLElement>('[role="option"]')];
  expect(rows.map((row) => row.textContent)).toEqual([expect.stringContaining("Analyst"), expect.stringContaining("Editor")]);
  await act(async () => { rows[1]!.click(); });
};

it("sends a file from the attach button into the thread, also with no words, and shows it there", async () => {
  await type("");
  posted.length = 0;
  await attachPlan();
  expect(chips()).toBe(1);
  await sendReply();
  expect(posted).toEqual([expect.objectContaining({ text: '<attached-file path="/uploads/plan.pdf" name="plan.pdf" />', threadId: "room-thread", threadRootId: "root" })]);
  expect(chips()).toBe(0);
});

it("puts the cursor back in the reply box after a file is attached, so Enter sends", async () => {
  const button = panel()!.querySelector<HTMLButtonElement>('[aria-label="Attach a file"]')!;
  button.focus();
  await attachPlan();
  await act(async () => { await new Promise((resolve) => requestAnimationFrame(resolve)); });
  expect(document.activeElement).toBe(box());
  await sendReply();
});

it("waits for an upload before Enter sends", async () => {
  posted.length = 0;
  let finish = () => {};
  upload = new Promise((resolve) => { finish = resolve; });
  await type("With the plan");
  await attachPlan();
  await enter();
  expect(posted).toEqual([]);
  expect(box().value).toBe("With the plan");
  finish();
  upload = undefined;
  await settle();
  await enter();
  expect(posted).toEqual([expect.objectContaining({ text: expect.stringContaining("plan.pdf") })]);
});

it("keeps an image the answering bot can't see in the box, and Escape closes its preview before the pane", async () => {
  posted.length = 0;
  await type("@Quill");
  await attach([new File(["png"], "chart.png", { type: "image/png" })]);
  await type("Look at this");
  await enter();
  expect(posted).toEqual([]);
  expect(box().value).toBe("Look at this");
  expect(panel()!.textContent).toContain("does not support image attachments");
  await act(async () => { panel()!.querySelector<HTMLButtonElement>('[aria-label*="chart.png"]')!.click(); });
  const preview = document.querySelector<HTMLElement>('[role="dialog"]')!;
  await act(async () => { preview.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  expect(document.querySelector('[role="dialog"]')).toBeNull();
  expect(panel()).not.toBeNull();
  await act(async () => { panel()!.querySelector<HTMLButtonElement>('[aria-label="Remove file"]')!.click(); });
  await type("");
});

it("shows a reply's file by its name", async () => {
  await attachPlan();
  await type("The plan");
  await act(async () => { host.querySelector<HTMLButtonElement>("[data-room-thread-send]")!.click(); });
  expect([...panel()!.querySelectorAll("[data-room-thread-line]")].at(-1)?.textContent).toContain("plan.pdf");
  expect(panel()!.textContent).not.toContain("<attached-file");
  await settle();
});

it.each(["paste", "drop"])("attaches a file from a %s in the pane", async (type) => {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, type === "paste" ? "clipboardData" : "dataTransfer", { value: {
    types: ["Files"], files: plan(), items: plan().map((file) => ({ kind: "file", type: file.type, getAsFile: () => file })), getData: () => "",
  } });
  await act(async () => { (type === "paste" ? box() : panel()!).dispatchEvent(event); });
  await settle();
  expect(chips()).toBe(1);
  await act(async () => { panel()!.querySelector<HTMLButtonElement>('[aria-label="Remove file"]')!.click(); });
  expect(chips()).toBe(0);
});

it("sends the bot picked from the @ list with the reply, and Escape closes the list before the pane", async () => {
  posted.length = 0;
  await type("@Qu");
  await act(async () => { box().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); });
  expect(panel()).not.toBeNull();
  await type("");
  await pickQuillEditor();
  expect(box().value).toBe("@Quill ");
  await sendReply();
  expect(posted).toEqual([expect.objectContaining({ text: "@Quill", mentions: ["quill-editor"], threadRootId: "root" })]);
});

it("keeps the words, the file and the picked bot of a reply the server refused", async () => {
  posted.length = 0;
  await pickQuillEditor();
  await attachPlan();
  refuse = true;
  await sendReply();
  refuse = false;
  expect(box().value).toBe("@Quill");
  expect(chips()).toBe(1);
  await sendReply();
  expect(posted).toHaveLength(2);
  expect(posted[1]).toMatchObject({ text: posted[0]!.text, mentions: ["quill-editor"], threadRootId: "root" });
  expect(posted[1]!.text).toContain("plan.pdf");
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
  await act(async () => { otherRoot.render(createElement(StoreProvider, null, createElement(RoomThreadPanel, { group, members: bots, rootId: "root", dispatch: (action: Action) => { sent.push(action); } }))); });
  expect(other.querySelector('[data-room-thread-step="failed"]')?.textContent).toContain("The model is unavailable");
  const retry = [...other.querySelectorAll('[data-room-thread-step="stopped"] button')].find((button) => button.textContent?.includes("Retry")) as HTMLButtonElement;
  await act(async () => { retry.click(); });
  expect(sent).toEqual([expect.objectContaining({ type: "sendGroup", text: "Once more", threadRootId: "root" })]);
  act(() => otherRoot.unmount());
  other.remove();
});

it("loads older messages until the thread's first one is there, and says so when it cannot", async () => {
  const group = { ...room, hasMore: true, messages: [line("late", "A late reply", { threadRootId: "old-root" })] } as Group;
  const other = document.createElement("div");
  document.body.append(other);
  const otherRoot = createRoot(other);
  const got: Action[] = [];
  const draw = (rootId: string) => act(async () => { otherRoot.render(createElement(StoreProvider, null, createElement(RoomThreadPanel, { key: rootId, group, members: bots, rootId, dispatch }))); });
  const dispatch = (action: Action) => { got.push(action); };
  let answer!: (response: Response) => void;
  older = () => new Promise((resolve) => { answer = resolve; });
  await draw("old-root");
  expect(other.textContent).toContain("Loading…");
  await act(async () => { answer(new Response(JSON.stringify({ messages: [line("old-root", "Where it began")], hasMore: true }))); });
  await settle();
  expect(got).toEqual([expect.objectContaining({ type: "olderMessages", threadId: "room-thread", hasMore: true, messages: [expect.objectContaining({ id: "old-root" })] })]);
  older = () => Promise.reject(new Error("offline"));
  await draw("never");
  await settle();
  expect(other.textContent).toContain("This message is no longer available.");
  older = undefined;
  act(() => otherRoot.unmount());
  other.remove();
});
