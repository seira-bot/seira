// @vitest-environment happy-dom
import { createElement, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initialState, type AppState, type Bot, type Group } from "@/state/store";

vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  StoreProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/lib/analytics", () => ({ initAnalytics: () => {}, track: () => {}, emailGateDone: () => true }));

const stored = new Map<string, string>([["seira-skin", "midnight"]]);
vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, String(value)), removeItem: (key: string) => void stored.delete(key) });
const { default: App } = await import("@/App");
const { readInterfaceMode, setInterfaceMode } = await import("@/lib/interface-mode");
const { setPanelThreadListHidden } = await import("@/lib/panel-thread-list");
const { clearToast, getPowerToast } = await import("@/lib/power");
const { BotEditorStore } = await import("@/state/store");

const bot = (id: string, name: string) => ({
  id, threadId: `${id}-main`, name, title: "", description: "", color: "green", notifications: true, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "test", model: "m" },
  tasks: [{ threadId: `${id}-main`, title: "First", createdAt: 1 }, { threadId: `${id}-two`, title: "Second", createdAt: 2 }],
}) as unknown as Bot;
const room = {
  id: "launch", threadId: "launch-main", name: "Launch", memberIds: ["atlas", "nova"], unread: false, createdAt: 1, messages: [], members: [],
  tasks: [{ threadId: "launch-main", title: "Kickoff", createdAt: 1 }, { threadId: "launch-plan", title: "Plan", createdAt: 2 }],
} as unknown as Group;

const dispatch = vi.fn();
let done = () => {};
const mount = () => {
  const state: AppState = { ...initialState, connected: true, hydrated: true, selectedId: "atlas", activeView: "chat", bots: [bot("atlas", "Atlas"), bot("nova", "Nova")], groups: [room] };
  const value = { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  flushSync(() => root.render(createElement(BotEditorStore, { value, children: createElement(App) })));
  done = () => { flushSync(() => root.unmount()); container.remove(); };
  return container;
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const nameOf = (element: Element) => (element.getAttribute("aria-label") ?? element.textContent ?? "").trim();
const controls = () => [...document.querySelectorAll<HTMLElement>('button, [role^="menuitem"]')];
const click = (element: Element | null | undefined) => flushSync(() => (element as HTMLElement).click());
const profileButton = () => controls().find((element) => element.getAttribute("aria-haspopup") === "menu" && nameOf(element).startsWith("You"));
const openPlusMenu = () => click(document.querySelector('[data-ui="sidebar.new"]'));
const closePlusMenu = openPlusMenu;

/** Each kind of control, counted by the places on screen that offer it. */
function places() {
  const newThread = controls().filter((element) => /^(New thread|New chat|New conversation)/.test(nameOf(element))).length;
  const threadSwitch = [
    document.querySelectorAll("[data-panel-thread]").length > 0,
    ...document.querySelectorAll("[data-thread-chip], [data-thread-switcher]"),
    document.querySelectorAll("[data-sidebar-thread-row]").length > 0,
    ...controls().filter((element) => /^Expand .* threads$/.test(nameOf(element))),
  ].filter(Boolean).length;
  const botSwitch = [
    document.querySelectorAll("[data-sidebar-bot-row]").length > 0,
    document.querySelector("[data-bot-dock]"),
    ...document.querySelectorAll("[data-new-thread-with]"),
  ].filter(Boolean).length;
  const viewSwitch = document.querySelectorAll('[data-menu-segments], [data-settings-mode-picker], [role="radiogroup"][aria-label="View"]').length;
  return { newThread, threadSwitch, botSwitch, viewSwitch };
}

beforeEach(() => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.startsWith("(min-width"), media: query, addEventListener: () => {}, removeEventListener: () => {} }));
  dispatch.mockClear();
  setPanelThreadListHidden(false);
  setInterfaceMode("panel");
});
afterEach(() => {
  done();
  clearToast();
  setPanelThreadListHidden(false);
  vi.unstubAllGlobals();
});

describe("Panel while pane 2 shows the threads", () => {
  it("offers New thread, thread switching, bot switching and view switching in exactly one place each", async () => {
    mount();
    await settle();
    expect(document.querySelector('[data-panel-pane="threads"]')).not.toBeNull();
    openPlusMenu();
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
    expect({ newThread: places().newThread, botSwitch: places().botSwitch }).toEqual({ newThread: 1, botSwitch: 1 });
    closePlusMenu();
    click(profileButton());
    await settle();
    expect(places()).toEqual({ newThread: 1, threadSwitch: 1, botSwitch: 1, viewSwitch: 1 });
    expect(document.querySelector("[data-panel-new-thread]")).not.toBeNull();
    expect(document.querySelector("[data-thread-title]")?.textContent).toBe("First");
  });

  it("gives the header back its thread switcher while pane 2 is hidden", async () => {
    setPanelThreadListHidden(true);
    mount();
    await settle();
    expect(document.querySelector('[data-panel-pane="threads"]')).toBeNull();
    expect(document.querySelectorAll("[data-thread-chip]")).toHaveLength(1);
  });

  it("keeps Advanced's row New thread, header switcher and New chat", async () => {
    setInterfaceMode("advanced");
    mount();
    await settle();
    expect(document.querySelectorAll("[data-thread-chip]")).toHaveLength(1);
    expect(controls().filter((element) => nameOf(element) === "New thread").length).toBeGreaterThan(1);
    openPlusMenu();
    expect(controls().some((element) => nameOf(element) === "New chat")).toBe(true);
  });
});

describe("the view switch in the profile menu", () => {
  it("names the view on the profile button, and opens on the current view as a menuitemradio group", async () => {
    mount();
    await settle();
    expect(nameOf(profileButton()!)).toBe("You, Panel view");
    flushSync(() => profileButton()!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true })));
    await settle();
    const group = document.querySelector('[role="menu"] [role="group"][aria-label="View"]')!;
    expect(group.getAttribute("aria-describedby")).toBeTruthy();
    const views = [...group.querySelectorAll('[role="menuitemradio"]')];
    expect(views.map((view) => [view.textContent, view.getAttribute("aria-checked"), view.getAttribute("tabindex")])).toEqual([
      ["Simple", "false", "-1"], ["Advanced", "false", "-1"], ["Panel", "true", "-1"],
    ]);
    expect(document.activeElement).toBe(views[2]);
    const menu = document.querySelector('[role="menu"]')!;
    const key = (name: string) => flushSync(() => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })));
    key("ArrowRight");
    expect(document.activeElement).toBe(views[0]);
    key("ArrowLeft");
    expect(document.activeElement).toBe(views[2]);
    key("ArrowDown");
    expect(nameOf(document.activeElement!)).toBe("Compare views…");
    key("ArrowUp");
    expect(document.activeElement).toBe(views[2]);
    expect(menu.isConnected).toBe(true);
  });

  it("switches with the same announcement and Undo as Ctrl K", async () => {
    mount();
    await settle();
    click(profileButton());
    await settle();
    click([...document.querySelectorAll('[role="menuitemradio"]')].find((view) => view.textContent === "Simple"));
    expect(readInterfaceMode()).toBe("simple");
    expect(document.querySelector('[role="menu"]')).toBeNull();
    const toast = getPowerToast();
    expect(toast?.text).toBe("Switched to Simple view");
    flushSync(() => toast!.actions[0]!.run());
    expect(readInterfaceMode()).toBe("panel");
    expect(getPowerToast()?.text).toBe("Undone. Back to Panel view.");
  });

  it.each(["simple", "advanced"] as const)("is in the %s profile menu too, and leaves that profile button's words alone", async (mode) => {
    setInterfaceMode(mode);
    mount();
    await settle();
    expect(nameOf(profileButton()!)).toBe("You");
    expect(document.querySelector("[data-account-view]")).toBeNull();
    click(profileButton());
    await settle();
    const checked = document.querySelector('[role="menu"] [role="group"][aria-label="View"] [aria-checked="true"]');
    expect(checked?.textContent).toBe(mode === "simple" ? "Simple" : "Advanced");
  });

  it("opens Settings › Appearance › View from Compare views…", async () => {
    mount();
    await settle();
    click(profileButton());
    await settle();
    click(controls().find((element) => nameOf(element) === "Compare views…"));
    expect(dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "appearance", anchor: "view" });
  });
});
