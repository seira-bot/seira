// @vitest-environment happy-dom
import { act, createElement, type ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initialState, type Action, type AppState, type Bot, type Group, type Task } from "@/state/store";

vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  StoreProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/lib/analytics", () => ({ initAnalytics: () => {}, track: () => {}, emailGateDone: () => true }));

const stored = new Map<string, string>([["seira-skin", "midnight"]]);
vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, String(value)), removeItem: (key: string) => void stored.delete(key) });
const { default: App } = await import("@/App");
const { setInterfaceMode } = await import("@/lib/interface-mode");
const { closePanelActivity } = await import("@/lib/panel-activity");
const { setPanelThreadListHidden } = await import("@/lib/panel-thread-list");
const { openCommandPalette } = await import("@/components/CommandPalette");
const { BotEditorStore, reducer } = await import("@/state/store");

const RECENT_KEY = "seira-inbox-recent-threads";
const NOW = Date.now();
const task = (threadId: string, title: string, ago: number, extra: Partial<Task> = {}): Task =>
  ({ threadId, title, createdAt: NOW - 90_000_000, updatedAt: NOW - ago, ...extra } as Task);
const bot = (id: string, name: string, tasks: Task[]) => ({
  id, threadId: tasks[0]!.threadId, name, title: "", description: "", color: "green", notifications: true, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "test", model: "m" }, tasks,
}) as unknown as Bot;
const atlas = bot("atlas", "Atlas", [task("a-main", "Atlas main", 60_000), task("a-busy", "Drafting", 120_000, { busy: true })]);
const nova = bot("nova", "Nova", [
  task("n-main", "Nova main", 3_600_000),
  task("n-ask", "Pick a vendor", 600_000, { activity: "waiting-on-you" }),
  task("n-roadmap", "Roadmap review", 7_200_000),
]);
const room = {
  id: "launch", threadId: "l-main", name: "Launch", memberIds: ["atlas", "nova"], unread: false, createdAt: 1, members: [], queue: [],
  messages: [{ id: "m-fail", role: "assistant", kind: "activity", text: "", tool: { name: "error: timed out", ok: false } }],
  tasks: [task("l-main", "Kickoff", 300_000), task("l-plan", "Plan", 9_000_000)],
} as unknown as Group;

let state: AppState;
let render = () => {};
let done = () => {};
const dispatched: Action[] = [];
const dispatch = (action: Action) => {
  dispatched.push(action);
  state = reducer(state, action);
  render();
};
const mount = () => {
  state = { ...initialState, connected: true, hydrated: true, selectedId: "atlas", activeView: "chat", bots: [atlas, nova], groups: [room] };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  render = () => root.render(createElement(BotEditorStore, {
    value: { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} },
    children: createElement(App),
  }));
  act(render);
  done = () => { act(() => root.unmount()); container.remove(); };
};
const settle = () => act(() => new Promise((resolve) => setTimeout(resolve, 0)));
const click = (element: Element | null | undefined) => act(() => (element as HTMLElement).click());
const entry = () => document.querySelector<HTMLElement>("[data-panel-activity-entry]");
const activityPane = () => document.querySelector<HTMLElement>("[data-panel-activity]");
const threadsPane = () => document.querySelector<HTMLElement>('[data-panel-pane="threads"]');
const rowsOf = (section: string) => [...document.querySelectorAll<HTMLElement>(`[data-panel-activity-section="${section}"] [data-panel-thread]`)];
const shownChat = () => {
  const owner = [...state.bots, ...state.groups].find((candidate) => candidate.id === state.selectedId)!;
  return { owner: owner.id, thread: ("switchingTo" in owner && owner.switchingTo) || owner.threadId };
};

beforeEach(() => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.startsWith("(min-width"), media: query, addEventListener: () => {}, removeEventListener: () => {} }));
  sessionStorage.clear();
  window.history.replaceState(null, "", "/");
  dispatched.length = 0;
  closePanelActivity();
  setPanelThreadListHidden(false);
  setInterfaceMode("panel");
});
afterEach(() => {
  done();
  closePanelActivity();
  vi.unstubAllGlobals();
});

describe("Panel Activity", () => {
  it("shows, in pane 2, only the threads waiting on you or failed, from every bot and room, newest first, with where each lives", async () => {
    mount();
    await settle();
    expect(entry()!.getAttribute("aria-label")).toBe("Activity, 2 need you");
    click(entry());
    await settle();
    expect(activityPane()).not.toBeNull();
    expect(threadsPane()).toBe(activityPane());
    const rows = rowsOf("needsYou");
    expect(rows.map((row) => [row.dataset.panelOwner, row.dataset.panelThread, row.dataset.status])).toEqual([
      ["launch", "l-main", "failed"],
      ["nova", "n-ask", "waiting"],
    ]);
    expect(rows[0]!.textContent).toContain("Kickoff");
    expect(rows[0]!.textContent).toContain("Launch");
    expect(rows[1]!.textContent).toContain("Waiting on you");
    expect(rows[1]!.textContent).toContain("Nova");
    expect(entry()!.getAttribute("aria-current")).toBe("true");
    expect(document.querySelector('[data-panel-row-button="atlas"]')!.getAttribute("aria-current")).toBeNull();
  });

  it("opens a row's bot in pane 1, its thread in the chat and that bot's threads in pane 2", async () => {
    mount();
    await settle();
    click(entry());
    await settle();
    click(rowsOf("needsYou").find((row) => row.dataset.panelThread === "n-ask"));
    await settle();
    expect(shownChat()).toEqual({ owner: "nova", thread: "n-ask" });
    expect(activityPane()).toBeNull();
    expect(threadsPane()!.getAttribute("aria-label")).toBe("Threads of Nova");
    expect(document.querySelector('[data-panel-row-button="nova"]')!.getAttribute("aria-current")).toBe("true");
  });

  it("opens a room's row in that room", async () => {
    mount();
    await settle();
    click(entry());
    await settle();
    click(rowsOf("needsYou").find((row) => row.dataset.panelOwner === "launch"));
    await settle();
    expect(shownChat()).toEqual({ owner: "launch", thread: "l-main" });
    expect(threadsPane()!.getAttribute("aria-label")).toBe("Threads of Launch");
  });

  it("lists the threads opened before under Recently opened, the open one first, and opens one in its bot", async () => {
    sessionStorage.setItem(RECENT_KEY, JSON.stringify([{ botId: "nova", threadId: "n-roadmap" }, { botId: "launch", threadId: "l-plan" }]));
    mount();
    await settle();
    click(entry());
    await settle();
    expect(rowsOf("recent").map((row) => row.dataset.panelThread)).toEqual(["a-main", "n-roadmap", "l-plan"]);
    click(rowsOf("recent")[1]);
    await settle();
    expect(shownChat()).toEqual({ owner: "nova", thread: "n-roadmap" });
    expect(threadsPane()!.getAttribute("aria-label")).toBe("Threads of Nova");
  });

  it("leaves Activity for the thread list when its row is the thread already open", async () => {
    mount();
    await settle();
    click(entry());
    await settle();
    click(rowsOf("recent").find((row) => row.dataset.panelThread === "a-main"));
    await settle();
    expect(activityPane()).toBeNull();
    expect(threadsPane()!.getAttribute("aria-label")).toBe("Threads of Atlas");
  });

  it("goes back to the bot's threads when its row in pane 1 is chosen, even the bot already open", async () => {
    mount();
    await settle();
    click(entry());
    await settle();
    click(document.querySelector('[data-panel-row-button="atlas"]'));
    await settle();
    expect(activityPane()).toBeNull();
    expect(threadsPane()!.getAttribute("aria-label")).toBe("Threads of Atlas");
  });

  it("shows the thread list again when Activity is chosen while it is hidden", async () => {
    setPanelThreadListHidden(true);
    mount();
    await settle();
    expect(threadsPane()).toBeNull();
    click(entry());
    await settle();
    expect(activityPane()).not.toBeNull();
  });

  it("opens a Ctrl/Cmd+K result in the Panel panes: its owner in pane 1, the owner's threads in pane 2, the thread in the chat", async () => {
    mount();
    await settle();
    click(entry());
    await settle();
    act(() => openCommandPalette());
    await settle();
    const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
    act(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Roadmap review");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await settle();
    act(() => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    await settle();
    expect(shownChat()).toEqual({ owner: "nova", thread: "n-roadmap" });
    expect(activityPane()).toBeNull();
    expect(threadsPane()!.getAttribute("aria-label")).toBe("Threads of Nova");
    expect(document.querySelector('[data-panel-thread="n-roadmap"]')!.getAttribute("aria-current")).toBe("true");
  });

  it.each(["simple", "advanced"] as const)("has no Activity entry in %s", async (mode) => {
    setInterfaceMode(mode);
    mount();
    await settle();
    expect(entry()).toBeNull();
  });
});
