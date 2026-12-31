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
const { setSingleKeyShortcuts } = await import("@/lib/single-key-shortcuts");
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
const listbox = () => activityPane()!.querySelector<HTMLElement>('[role="listbox"]')!;
const options = () => [...activityPane()!.querySelectorAll<HTMLElement>('[role="option"]')];
const names = () => options().map((option) => option.dataset.panelThread);
const stops = () => options().filter((option) => option.tabIndex === 0);
const focus = (element: HTMLElement) => act(() => element.focus());
const key = (element: Element, init: KeyboardEventInit) => {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  act(() => { element.dispatchEvent(event); });
  return event;
};
const setTasks = (botId: string, change: (tasks: Task[]) => Task[]) => act(() => {
  state = { ...state, bots: state.bots.map((candidate) => candidate.id === botId ? { ...candidate, tasks: change(candidate.tasks!) } : candidate) };
  render();
});
const openActivity = async () => {
  mount();
  await settle();
  click(entry());
  await settle();
};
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
  setSingleKeyShortcuts(true);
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

  it("marks a running thread in Recently opened with the same bar", async () => {
    sessionStorage.setItem(RECENT_KEY, JSON.stringify([{ botId: "atlas", threadId: "a-busy" }]));
    await openActivity();
    const running = rowsOf("recent").find((row) => row.dataset.panelThread === "a-busy")!;
    expect(running.className).toContain("before:bg-success");
    for (const row of rowsOf("needsYou")) expect(row.className).not.toContain("before:bg-success");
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

describe("Panel Activity as a listbox", () => {
  beforeEach(() => sessionStorage.setItem(RECENT_KEY, JSON.stringify([{ botId: "nova", threadId: "n-ask" }, { botId: "nova", threadId: "n-roadmap" }])));

  it("is one listbox named Activity, with a labelled group per section and only options inside", async () => {
    await openActivity();
    expect(activityPane()!.querySelectorAll('[role="listbox"]')).toHaveLength(1);
    expect(document.getElementById(listbox().getAttribute("aria-labelledby")!)!.textContent).toBe("Activity");
    const groups = [...listbox().querySelectorAll<HTMLElement>('[role="group"]')];
    expect(groups.map((group) => document.getElementById(group.getAttribute("aria-labelledby")!)!.textContent)).toEqual(["Waiting on you or failed", "Recently opened"]);
    expect(listbox().querySelectorAll("ul, li, h3, p")).toHaveLength(0);
    expect(names()).toEqual(["l-main", "n-ask", "a-main", "n-ask", "n-roadmap"]);
  });

  it("names each option with its title, bot or room, status, time and unread", async () => {
    await openActivity();
    setTasks("nova", (tasks) => tasks.map((item) => item.threadId === "n-ask" ? { ...item, unread: true } : item));
    expect(rowsOf("needsYou").map((row) => row.getAttribute("aria-label"))).toEqual([
      "Kickoff, Launch, Failed, 5 minutes ago",
      "Pick a vendor, Nova, Waiting on you, 10 minutes ago, unread",
    ]);
  });

  it("has one Tab stop, on the first row, and ↑/↓/Home/End move it across the groups, also for a thread in both", async () => {
    await openActivity();
    expect(stops()).toEqual([options()[0]]);
    focus(options()[0]!);
    const walk = (name: string, at: number) => {
      expect(key(document.activeElement!, { key: name }).defaultPrevented).toBe(true);
      expect(document.activeElement).toBe(options()[at]);
      expect(stops()).toEqual([options()[at]]);
    };
    walk("ArrowUp", 0);
    walk("ArrowDown", 1);
    walk("ArrowDown", 2);
    walk("ArrowDown", 3);
    walk("End", 4);
    walk("ArrowDown", 4);
    walk("Home", 0);
  });

  it("moves focus to the row now in its place when the row leaves the list", async () => {
    await openActivity();
    focus(rowsOf("needsYou")[1]!);
    setTasks("nova", (tasks) => tasks.filter((item) => item.threadId !== "n-ask"));
    expect(names()).toEqual(["l-main", "a-main", "n-roadmap"]);
    expect(document.activeElement).toBe(options()[1]);
    expect(stops()).toEqual([options()[1]]);
  });

  it("moves focus to the last row when the last row leaves the list", async () => {
    await openActivity();
    focus(options()[4]!);
    setTasks("nova", (tasks) => tasks.filter((item) => item.threadId !== "n-roadmap"));
    expect(names()).toEqual(["l-main", "n-ask", "a-main", "n-ask"]);
    expect(document.activeElement).toBe(options()[3]);
  });

  it("follows the same thread to Recently opened once it no longer waits on you", async () => {
    await openActivity();
    focus(rowsOf("needsYou")[1]!);
    setTasks("nova", (tasks) => tasks.map((item) => item.threadId === "n-ask" ? { ...item, activity: undefined } : item));
    expect(names()).toEqual(["l-main", "a-main", "n-ask", "n-roadmap"]);
    expect(document.activeElement).toBe(rowsOf("recent")[1]);
  });

  it("keeps focus on its row when the rows change order", async () => {
    await openActivity();
    const row = rowsOf("needsYou")[1]!;
    focus(row);
    setTasks("nova", (tasks) => tasks.map((item) => item.threadId === "n-ask" ? { ...item, updatedAt: NOW } : item));
    expect(rowsOf("needsYou")[0]).toBe(row);
    expect(document.activeElement).toBe(row);
    expect(stops()).toEqual([row]);
  });

  it("does not take focus from elsewhere when a row leaves the list", async () => {
    await openActivity();
    focus(rowsOf("needsYou")[1]!);
    focus(entry()!);
    setTasks("nova", (tasks) => tasks.filter((item) => item.threadId !== "n-ask"));
    expect(document.activeElement).toBe(entry());
  });

  it("reads an empty section as a heading and a sentence outside the listbox", async () => {
    await openActivity();
    act(() => { state = { ...state, groups: [] }; render(); });
    focus(rowsOf("needsYou")[0]!);
    setTasks("nova", (tasks) => tasks.filter((item) => item.threadId !== "n-ask"));
    const section = document.querySelector<HTMLElement>('[data-panel-activity-section="needsYou"]')!;
    expect(section.querySelector("h3")!.textContent).toBe("Waiting on you or failed");
    expect(section.querySelector("p")!.textContent).toBe("Nothing waits on you.");
    expect(section.closest('[role="listbox"]')).toBeNull();
    expect(section.compareDocumentPosition(listbox()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(names()).toEqual(["a-main", "n-roadmap"]);
    expect(document.activeElement).toBe(options()[0]);
  });

  it("puts focus on the thread's row in the thread list when its Activity row is the thread already open", async () => {
    await openActivity();
    const row = rowsOf("recent")[0]!;
    focus(row);
    click(row);
    await act(() => new Promise((resolve) => setTimeout(resolve, 50)));
    expect(activityPane()).toBeNull();
    expect(document.activeElement).toBe(threadsPane()!.querySelector('[data-panel-thread="a-main"]'));
  });

  it("is a stop of F6 and Shift+F6", async () => {
    await openActivity();
    const sidebar = document.querySelector<HTMLElement>("[data-sidebar-root]")!;
    focus(entry()!);
    key(entry()!, { key: "F6" });
    expect(document.activeElement).toBe(activityPane());
    focus(options()[0]!);
    key(options()[0]!, { key: "F6", shiftKey: true });
    expect(document.activeElement).toBe(sidebar);
  });

  it.each([true, false])("leaves N and / alone, with single-key shortcuts on: %s", async (on) => {
    setSingleKeyShortcuts(on);
    await openActivity();
    focus(options()[0]!);
    dispatched.length = 0;
    expect(key(options()[0]!, { key: "n", code: "KeyN" }).defaultPrevented).toBe(false);
    expect(key(options()[0]!, { key: "/" }).defaultPrevented).toBe(false);
    expect(dispatched).toEqual([]);
    expect(document.activeElement).toBe(options()[0]);
    expect(activityPane()!.querySelector("[aria-keyshortcuts]")).toBeNull();
  });
});
