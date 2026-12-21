// @vitest-environment happy-dom
import { createElement, useReducer, type ReactNode } from "react";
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
const { setInterfaceMode } = await import("@/lib/interface-mode");
const { setPanelThreadListHidden } = await import("@/lib/panel-thread-list");
const { setPanelFilesOpen, setPanelStep } = await import("@/lib/panel-pane");
const { closeRoomPanel } = await import("@/lib/room-panel");
const { BotEditorStore, reducer } = await import("@/state/store");

const bot = (id: string, name: string) => ({
  id, threadId: `${id}-main`, name, title: "", description: "", color: "green", notifications: true, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "test", model: "m" },
  tasks: [{ threadId: `${id}-main`, title: "First", createdAt: 1 }, { threadId: `${id}-two`, title: "Second", createdAt: 2 }],
}) as unknown as Bot;
const room = {
  id: "launch", threadId: "launch-main", name: "Launch", memberIds: ["atlas", "nova"], unread: false, createdAt: 1, messages: [], members: [], bulletin: "", description: "",
  tasks: [{ threadId: "launch-main", title: "Kickoff", createdAt: 1 }],
} as unknown as Group;

let width = 1280;
let done = () => {};
let current: AppState = initialState;
let send: (action: Parameters<typeof reducer>[1]) => void = () => {};

function Host({ start }: { start: AppState }) {
  const [state, dispatch] = useReducer(reducer, start);
  current = state;
  send = dispatch;
  const value = { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  return createElement(BotEditorStore, { value, children: createElement(App) });
}

const mount = (selectedId = "atlas") => {
  const start: AppState = { ...initialState, connected: true, hydrated: true, selectedId, activeView: "chat", bots: [bot("atlas", "Atlas"), bot("nova", "Nova")], groups: [room] };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  flushSync(() => root.render(createElement(Host, { start })));
  done = () => { flushSync(() => root.unmount()); container.remove(); };
};
const waitFor = async (selector: string) => {
  for (let i = 0; i < 150 && !document.querySelector(selector); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  return document.querySelector(selector);
};
const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };
const click = (element: Element | null | undefined) => flushSync(() => (element as HTMLElement).click());
const key = (target: Element, name: string, init: KeyboardEventInit = {}) =>
  flushSync(() => target.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true, ...init })));
const toolbar = () => document.querySelector<HTMLElement>('[role="toolbar"][aria-label="Side pane"]');
const button = (view: string) => document.querySelector<HTMLButtonElement>(`[data-panel-pane-button="${view}"]`)!;
const pane = () => document.querySelector<HTMLElement>('[data-panel-pane="context"]');
const announced = () => document.querySelector("[data-panel-pane-announce]")?.textContent ?? "";

beforeEach(() => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  vi.stubGlobal("matchMedia", (query: string) => {
    const min = /min-width:\s*(\d+)/.exec(query), max = /max-width:\s*([\d.]+)/.exec(query);
    const matches = min ? width >= Number(min[1]) : max ? width <= Number(max[1]) : false;
    return { matches, media: query, addEventListener: () => {}, removeEventListener: () => {} };
  });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  window.history.replaceState(null, "", "/");
  for (const name of Array.from(stored.keys())) if (name !== "seira-skin") stored.delete(name);
  setPanelThreadListHidden(false);
  setPanelFilesOpen(false);
  setPanelStep("chat");
  closeRoomPanel();
  setInterfaceMode("panel");
});
afterEach(() => {
  done();
  vi.unstubAllGlobals();
  width = 1280;
});

const at = (next: number) => {
  width = next;
  Object.defineProperty(window, "innerWidth", { configurable: true, value: next });
};

describe("pane 4 at 1280 px", () => {
  it("is one toolbar with one Tab stop, and opens one view at a time in one aside named after it", async () => {
    mount();
    await settle();
    const bar = toolbar()!;
    expect(bar.closest("[data-chathead-controls]")).not.toBeNull();
    const buttons = [...bar.querySelectorAll("button")];
    expect(buttons.map((b) => b.getAttribute("aria-label"))).toEqual(["Screen", "Files", "Details", "Run log"]);
    expect(buttons.filter((b) => b.tabIndex === 0)).toHaveLength(1);
    expect(buttons.every((b) => b.getAttribute("aria-pressed") === "false")).toBe(true);
    expect(pane()).toBeNull();
    // The old computer button gives way to the toolbar; the app tour's computer step points at Screen instead.
    expect([...document.querySelectorAll('[data-tour="computer"]')]).toEqual([button("screen")]);

    for (const [view, name] of [["screen", "Screen"], ["files", "Files"], ["details", "Details"], ["log", "Run log"]] as const) {
      click(button(view));
      await settle();
      expect(document.querySelectorAll('[data-panel-pane="context"]')).toHaveLength(1);
      expect(pane()!.tagName).toBe("ASIDE");
      expect(pane()!.getAttribute("aria-label")).toBe(`Side pane: ${name}`);
      expect(pane()!.dataset.panelPaneTier).toBe("dock");
      expect(button(view).getAttribute("aria-pressed")).toBe("true");
      expect(buttons.filter((b) => b.getAttribute("aria-pressed") === "true")).toHaveLength(1);
      expect(announced()).toBe(`${name} is open on the right`);
      // No landmark inside pane 4, and no other side panel beside it.
      expect(pane()!.querySelectorAll("aside")).toHaveLength(0);
      expect(document.querySelectorAll("[data-computer-panel], [data-app-preview], [data-room-panel]").length).toBeLessThanOrEqual(1);
      const open = [current.computerOpen, current.settingsOpen, current.inspectorOpen, current.activityOpen].filter(Boolean).length;
      expect(open).toBe(view === "files" ? 0 : 1);
    }
  });

  it("folds pane 1 to its rail while pane 4 is docked at 1280 px, so the chat keeps 480 px", async () => {
    mount();
    await settle();
    const sidebar = document.querySelector("[data-sidebar-root]")!;
    expect(sidebar.className).not.toMatch(/w-\[(80|92)px\]/);
    click(button("details"));
    await settle();
    expect(sidebar.className).toMatch(/w-\[(80|92)px\]/);
  });

  it("closes from the pressed button, Esc inside the pane or ×, with focus back on the button", async () => {
    mount();
    await settle();
    click(button("files"));
    await settle();
    click(button("files"));
    await settle();
    expect(pane()).toBeNull();
    expect(document.activeElement).toBe(button("files"));

    click(button("files"));
    await settle();
    key(pane()!.querySelector("button")!, "Escape");
    await settle();
    expect(pane()).toBeNull();
    expect(document.activeElement).toBe(button("files"));

    click(button("files"));
    await settle();
    click(pane()!.querySelector('button[aria-label="Close the side pane"]'));
    await settle();
    expect(pane()).toBeNull();
    expect(document.activeElement).toBe(button("files"));
  });

  it("moves along the toolbar with the arrow keys, Home and End", async () => {
    mount();
    await settle();
    button("screen").focus();
    key(button("screen"), "ArrowRight");
    expect(document.activeElement).toBe(button("files"));
    key(button("files"), "End");
    expect(document.activeElement).toBe(button("log"));
    key(button("log"), "ArrowRight");
    expect(document.activeElement).toBe(button("screen"));
    key(button("screen"), "ArrowLeft");
    expect(document.activeElement).toBe(button("log"));
    key(button("log"), "Home");
    expect(document.activeElement).toBe(button("screen"));
    expect([...toolbar()!.querySelectorAll("button")].filter((b) => b.tabIndex === 0)).toEqual([button("screen")]);
  });

  it("reaches pane 4 with F6 and back round with Shift+F6", async () => {
    mount();
    await settle();
    click(button("files"));
    await settle();
    const chat = document.querySelector("main[data-look=chat]")!;
    button("files").focus();
    key(chat, "F6");
    expect(pane()!.contains(document.activeElement)).toBe(true);
    key(pane()!, "F6");
    expect(document.querySelector("[data-sidebar-root]")!.contains(document.activeElement)).toBe(true);
    key(document.activeElement!, "F6", { shiftKey: true });
    expect(pane()!.contains(document.activeElement)).toBe(true);
  });

  it("goes inert while a modal dialog is open", async () => {
    mount();
    await settle();
    click(button("files"));
    await settle();
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("aria-modal", "true");
    document.body.append(dialog);
    await settle();
    expect(pane()!.hasAttribute("inert")).toBe(true);
    dialog.remove();
    await settle();
    expect(pane()!.hasAttribute("inert")).toBe(false);
  });

  it("keeps one view when a panel opens from elsewhere: a bot panel opened elsewhere replaces Screen with Details", async () => {
    mount();
    await settle();
    click(button("screen"));
    await settle();
    expect(current.computerOpen).toBe(true);
    // Today's bot pill and menus open the bot panel with toggleSettings, which leaves the computer open; Panel keeps one.
    flushSync(() => send({ type: "toggleSettings", open: true }));
    await settle();
    expect(current.computerOpen).toBe(false);
    expect(pane()!.getAttribute("aria-label")).toBe("Side pane: Details");
  });

  it("opens a fork as a thread in the chat, not in a panel of its own", async () => {
    mount();
    await settle();
    flushSync(() => send({ type: "openForkPanel", kind: "bot", ownerId: "atlas", threadId: "atlas-two", loadId: "l1" } as Parameters<typeof reducer>[1]));
    await settle();
    expect(current.forkPanel).toBeNull();
    expect(document.querySelector('aside[aria-label="Fork"]')).toBeNull();
  });

  it("opens a room's Details from the room header", async () => {
    mount("launch");
    await settle();
    expect([...toolbar()!.querySelectorAll("button")].map((b) => b.getAttribute("aria-label"))).toEqual(["Details"]);
    click(button("details"));
    await waitFor("[data-room-panel]");
    expect(pane()!.getAttribute("aria-label")).toBe("Side pane: Details");
    expect(pane()!.querySelector("[data-room-panel]")).not.toBeNull();
  });
});

describe("pane 4 from 1024 to 1279 px", () => {
  it("lies over the chat, takes focus, and closes when a click lands outside it", async () => {
    at(1100);
    mount();
    await settle();
    expect(document.querySelector("[data-sidebar-root]")!.className).toMatch(/w-\[(80|92)px\]/);
    click(button("files"));
    await settle();
    expect(pane()!.dataset.panelPaneTier).toBe("overlay");
    expect(pane()!.contains(document.activeElement)).toBe(true);
    flushSync(() => document.querySelector("main[data-look=chat]")!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true })));
    await settle();
    expect(pane()).toBeNull();
  });
});

describe("below 1024 px", () => {
  it("shows pane 2, the chat and pane 4 as steps, each with a way back", async () => {
    at(800);
    mount();
    await settle();
    const row = () => document.querySelector("[data-panel-step]")!;
    expect(row().getAttribute("data-panel-step")).toBe("chat");
    click(document.querySelector('[data-panel-step-back] button[aria-label="Back to the threads"]'));
    await settle();
    expect(row().getAttribute("data-panel-step")).toBe("threads");
    click(document.querySelector('[data-panel-thread="atlas-two"]'));
    await settle();
    expect(row().getAttribute("data-panel-step")).toBe("chat");

    click(button("screen"));
    await settle();
    expect(row().getAttribute("data-panel-step")).toBe("context");
    expect(pane()!.dataset.panelPaneTier).toBe("step");
    expect(announced()).toBe("Screen. Back returns to the thread.");
    click(document.querySelector('[data-panel-step-back] button[aria-label="Back to the thread"]'));
    await settle();
    expect(pane()).toBeNull();
    expect(row().getAttribute("data-panel-step")).toBe("chat");
    expect(document.activeElement).toBe(button("screen"));
  });
});

describe("Simple and Advanced", () => {
  it.each(["simple", "advanced"] as const)("%s has no pane 4 toolbar and keeps its own side panels", async (mode) => {
    setInterfaceMode(mode);
    mount();
    await settle();
    expect(toolbar()).toBeNull();
    expect(document.querySelector("[data-panel-step]")).toBeNull();
    flushSync(() => setPanelFilesOpen(true));
    await settle();
    expect(pane()).toBeNull();
  });

  it("Advanced keeps the computer button and its panel as an aside of its own", async () => {
    setInterfaceMode("advanced");
    mount();
    await settle();
    click(document.querySelector('[data-tour="computer"]'));
    const computer = await waitFor("[data-computer-panel]");
    expect(computer?.tagName).toBe("ASIDE");
    expect(pane()).toBeNull();
  });
});
