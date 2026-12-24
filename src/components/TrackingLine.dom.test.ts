// @vitest-environment happy-dom
import { createElement, type ComponentType } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, Group, Message, Task } from "@/state/store";
import type { SidebarMenuItem } from "./SidebarPopoverMenu";

const fixture = vi.hoisted(() => ({ canWrite: true as boolean | null, level: undefined as string | undefined, items: [] as SidebarMenuItem[] }));
vi.mock("./DesktopCapabilities", () => ({
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false, reasonCode: "x", message: "" } }, ready: true }),
  useCaptionChrome: () => ({}),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({
  useCanWriteIn: (_threadId: string, level?: string) => (level === "view" ? false : fixture.canWrite),
  useReactor: () => "user",
  readViewer: async () => ({ kind: "loopback" }),
}));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("./ApprovalModeSelector", () => ({ ApprovalModeSelector: () => null }));
vi.mock("./SidebarPopoverMenu", async (importOriginal) => ({
  ...await importOriginal<typeof import("./SidebarPopoverMenu")>(),
  SidebarPopoverMenu: (props: { items: SidebarMenuItem[] }) => { fixture.items = props.items; return null; },
}));

const { ChatView } = await import("./ChatView");
const { ChatMoreMenu } = await import("./ChatMoreMenu");
const { GroupView } = await import("./GroupView");
const { RoomMoreMenu } = await import("./RoomMoreMenu");
const { SidebarThreadRow } = await import("./SidebarThreadRow");
const { BotEditorStore, initialState } = await import("@/state/store");
const { setTeamChats } = await import("@/state/team-chats");
const { setLocale } = await import("@/lib/i18n");

type Mark = Pick<Task, "tracked" | "closedBy">;
const WORDS = { tracked: "Tracking this as work.", untracked: "Not tracking this as work.", renamed: "This work is now called “Launch”." };
const line = (id: string, tracking: keyof typeof WORDS, at: number): Message =>
  ({ id, role: "bot", kind: "activity", at, tool: { name: `notice: ${WORDS[tracking]}`, ok: true }, tracking });
const answer: Message = { id: "answer", role: "bot", kind: "text", text: "Here is the launch plan", at: 5 };
const task = (extra: Partial<Task> = {}): Task => ({ threadId: "t1", title: "Launch", createdAt: 1, busy: false, activity: "idle", ...extra });
const bot = (messages: Message[], extra: Partial<Task> = {}): Bot => ({
  id: "nova", threadId: "t1", name: "Nova", title: "", description: "", color: "green", notifications: true, unread: false, busy: false,
  messages, modelSelection: { instanceId: "test", model: "m" }, tasks: [task(extra)], yourAccess: fixture.level,
} as unknown as Bot);
const room = (messages: Message[], extra: Mark = {}): Group => ({
  id: "desk", threadId: "t1", name: "Desk", memberIds: ["nova"], defaultResponder: { kind: "mentions" }, bulletin: "", unread: false,
  createdAt: 1, setupCompletedAt: 1, messages, tasks: [{ threadId: "t1", title: "Launch", createdAt: 1, ...extra }],
} as unknown as Group);

let host: HTMLDivElement;
let root: Root;
let status = 200;
const dispatch = vi.fn();
const requests: Array<{ path: string; method?: string; body?: unknown }> = [];
const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise((done) => setTimeout(done, 0)); };

async function draw(owner: Bot | Group, what: ComponentType<never>, props: object) {
  const isRoom = "memberIds" in owner;
  const state: AppState = { ...initialState, connected: true, selectedId: owner.id, bots: isRoom ? [bot([])] : [owner], groups: isRoom ? [owner] : [] };
  const value = { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  flushSync(() => root.render(createElement(BotEditorStore, { value, children: createElement(what as ComponentType<object>, props) })));
  await settle();
}
const chat = (messages: Message[], extra: Partial<Task> = {}) => { const owner = bot(messages, extra); return draw(owner, ChatView, { bot: owner }); };
const roomChat = (messages: Message[], extra: Mark = {}) => { const owner = room(messages, extra); return draw(owner, GroupView, { group: owner }); };

const rowOf = (id: string) => host.querySelector<HTMLElement>(`[data-mid="${id}"] [data-tracking-line]`)!;
const buttons = (id: string) => [...rowOf(id).querySelectorAll("button")].map((button) => button.textContent);
const button = (name: string) => [...document.querySelectorAll("button")].find((candidate) => candidate.textContent === name)!;
const press = async (name: string, detail = 1) => {
  flushSync(() => button(name).dispatchEvent(new MouseEvent("click", { bubbles: true, detail })));
  await settle();
};
const trackItem = () => fixture.items.find((item) => item.key === "track");

beforeEach(() => {
  setLocale("en");
  Object.assign(fixture, { canWrite: true, level: undefined, items: [] });
  setTeamChats(null);
  status = 200;
  requests.length = 0;
  dispatch.mockClear();
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    if (/\/api\/threads\/t1\/(track|untrack|rename)$/.test(String(url))) {
      requests.push({ path: String(url), method: init?.method, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
      return new Response(JSON.stringify(status === 200 ? {} : { error: "not yours" }), { status, headers: { "content-type": "application/json" } });
    }
    return new Promise<Response>(() => {});
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});
afterAll(() => vi.unstubAllGlobals());

describe.each([["a bot's chat", chat], ["a group chat", roomChat]] as const)("the tracking line in %s", (_name, show) => {
  it("has Don't track and Rename on the newest line only", async () => {
    await show([line("old", "tracked", 1), line("off", "untracked", 2), line("new", "tracked", 3), answer], { tracked: true });
    expect(buttons("new")).toEqual(["Don't track", "Rename"]);
    expect(buttons("old")).toEqual([]);
    expect(buttons("off")).toEqual([]);
    await press("Don't track");
    expect(requests).toEqual([{ path: "/api/threads/t1/untrack", method: "POST" }]);
  });

  it("follows the thread's record when the newest line says something else", async () => {
    await show([line("moved", "tracked", 1), answer]);
    expect(buttons("moved")).toEqual([]);
    expect(rowOf("moved").textContent).toBe(WORDS.untracked);
    await show([line("moved", "untracked", 1), answer], { tracked: true });
    expect(buttons("moved")).toEqual(["Don't track", "Rename"]);
    expect(rowOf("moved").textContent).toContain(WORDS.tracked);
  });

  it("shows a person who may only read the words and no button", async () => {
    fixture.canWrite = false;
    await show([line("new", "tracked", 1), answer], { tracked: true });
    expect(rowOf("new").textContent).toBe(WORDS.tracked);
    fixture.canWrite = null;
    await show([line("new", "tracked", 1), answer], { tracked: true });
    expect(buttons("new")).toEqual([]);
  });
});

describe("the tracking line of a bot's thread", () => {
  it("says Done with Open result once the thread is closed, and not while its bot works", async () => {
    const closedBy = { botId: "nova", name: "Nova", at: 6 };
    await chat([line("new", "tracked", 1), answer], { tracked: true, closedBy });
    expect(rowOf("new").textContent).toBe("Done: LaunchOpen result");
    await press("Open result");
    expect(dispatch).toHaveBeenCalledWith({ type: "focusMessage", threadId: "t1", messageId: "answer" });
    await chat([line("new", "tracked", 1), answer], { tracked: true, closedBy, busy: true, activity: "working" });
    expect(buttons("new")).toEqual(["Don't track", "Rename"]);
    await chat([line("new", "tracked", 1), answer], { closedBy });
    expect(rowOf("new").textContent).toBe(WORDS.untracked);
  });

  it("renames in place with Enter, and Escape sends nothing and gives the button its focus back", async () => {
    await chat([line("new", "tracked", 1), answer], { tracked: true });
    await press("Rename");
    const field = () => host.querySelector<HTMLInputElement>("[data-thread-rename]")!;
    const type = (value: string) => flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field(), value);
      field().dispatchEvent(new Event("input", { bubbles: true }));
    });
    const key = async (name: string) => { flushSync(() => field().dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }))); await new Promise((done) => requestAnimationFrame(() => done(null))); await settle(); };
    expect(field().value).toBe("Launch");
    type("Other");
    await key("Escape");
    expect(requests).toEqual([]);
    expect(document.activeElement).toBe(button("Rename"));
    await press("Rename");
    type("Spring launch");
    await key("Enter");
    expect(requests).toEqual([{ path: "/api/threads/t1/rename", method: "POST", body: { title: "Spring launch" } }]);
    await chat([line("new", "tracked", 1), answer, line("newer", "renamed", 7)], { tracked: true, title: "Spring launch" });
    expect(rowOf("newer").contains(document.activeElement)).toBe(true);
  });

  it("offers no Rename for the chat that a team shares, whose name is fixed", async () => {
    await chat([line("new", "tracked", 1), answer], { tracked: true, sharedChat: true });
    expect(buttons("new")).toEqual(["Don't track"]);
  });

  it("moves the focus to the message box after Don't track from the keyboard, because the button goes away", async () => {
    await chat([line("new", "tracked", 1), answer], { tracked: true });
    const box = host.querySelector('[data-tour="composer"] textarea');
    expect(box).not.toBeNull();
    (document.activeElement as HTMLElement | null)?.blur();
    await press("Don't track", 1);
    expect(document.activeElement).not.toBe(box);
    await press("Don't track", 0);
    expect(document.activeElement).toBe(box);
  });

  it("shows why the server refused", async () => {
    status = 403;
    await chat([line("new", "tracked", 1), answer], { tracked: true });
    await press("Don't track");
    expect(dispatch).toHaveBeenCalledWith({ type: "error", message: expect.stringContaining("not yours") });
    expect(buttons("new")).toEqual(["Don't track", "Rename"]);
  });

  it("offers a team's Member the actions only in a thread they started", async () => {
    const show = () => chat([line("new", "tracked", 1), answer], { tracked: true });
    setTeamChats({ teamId: "acme", member: true, opened: [] });
    await show();
    expect(buttons("new")).toEqual([]);
    flushSync(() => setTeamChats({ teamId: "acme", member: true, opened: ["t1"] }));
    expect(buttons("new")).toEqual(["Don't track", "Rename"]);
    flushSync(() => setTeamChats({ teamId: "acme", member: false, opened: [] }));
    expect(buttons("new")).toEqual(["Don't track", "Rename"]);
    fixture.level = "view";
    await show();
    expect(buttons("new")).toEqual([]);
  });
});

describe("Track this in a thread's menus", () => {
  const menus = [
    ["a bot's chat", (extra: Mark) => { const owner = bot([answer], extra); return draw(owner, ChatMoreMenu, { bot: owner }); }],
    ["a group chat", (extra: Mark) => { const owner = room([answer], extra); return draw(owner, RoomMoreMenu, { group: owner }); }],
  ] as const;
  it.each(menus)("is in the ••• menu of %s, and turns into Don't track", async (_name, show) => {
    await show({});
    expect(trackItem()?.label).toBe("Track this");
    trackItem()!.onSelect();
    await settle();
    await show({ tracked: true });
    expect(trackItem()?.label).toBe("Don't track");
    trackItem()!.onSelect();
    await settle();
    expect(requests.map((request) => request.path)).toEqual(["/api/threads/t1/track", "/api/threads/t1/untrack"]);
    fixture.canWrite = false;
    await show({ tracked: true });
    expect(trackItem()).toBeUndefined();
  });

  it("is not in the menu of a bot-to-bot channel, which cannot be tracked", async () => {
    const owner = { ...room([answer]), dm: true } as Group;
    await draw(owner, RoomMoreMenu, { group: owner });
    expect(trackItem()).toBeUndefined();
  });

  it("is in the menu of a thread's row", async () => {
    const row = async (extra: Partial<Task>) => {
      const owner = bot([answer], extra);
      await draw(owner, SidebarThreadRow, { task: owner.tasks![0], ownerId: owner.id, current: true, locale: "en", onSelect: vi.fn(), onRename: vi.fn(), onDelete: vi.fn() });
    };
    const item = () => document.querySelector<HTMLButtonElement>("[data-track-thread]");
    await row({});
    flushSync(() => host.querySelector<HTMLButtonElement>("button[aria-expanded]")!.click());
    await settle();
    expect(item()?.textContent).toBe("Track this");
    await row({ tracked: true });
    expect(item()?.textContent).toBe("Don't track");
    fixture.canWrite = false;
    await row({ tracked: true });
    expect(item()).toBeNull();
    fixture.canWrite = true;
    await row({});
    flushSync(() => item()!.click());
    await settle();
    expect(requests.map((request) => request.path)).toEqual(["/api/threads/t1/track"]);
  });
});
