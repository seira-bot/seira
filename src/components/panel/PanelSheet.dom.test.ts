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

let width = 390;
let done = () => {};

function Host({ start }: { start: AppState }) {
  const [state, dispatch] = useReducer(reducer, start);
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
const announced = () => document.querySelector("[data-panel-pane-announce]")?.textContent ?? "";

beforeEach(() => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  vi.stubGlobal("matchMedia", (query: string) => {
    const min = /min-width:\s*(\d+)/.exec(query), max = /max-width:\s*([\d.]+)/.exec(query);
    const matches = min ? width >= Number(min[1]) : max ? width <= Number(max[1]) : false;
    return { matches, media: query, addEventListener: () => {}, removeEventListener: () => {} };
  });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: width });
  window.history.replaceState(null, "", "/?bot=atlas&thread=atlas-main");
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
  width = 390;
});


const sheet = () => document.querySelector<HTMLElement>('[role="dialog"][data-panel-pane-tier="sheet"]');
const opener = () => document.querySelector<HTMLButtonElement>('[data-panel-pane-button="sheet"]')!;
const appRoot = () => document.querySelector<HTMLElement>("[data-look=app]")!.closest("body > *") as HTMLElement;
const drain = () => new Promise((resolve) => setTimeout(resolve, 30));
let before = "";
const openSheet = async () => {
  mount();
  await settle();
  expect(toolbar()).toBeNull();
  before = JSON.stringify(window.history.state);
  click(opener());
  expect(await waitFor('[role="dialog"][data-panel-pane-tier="sheet"]')).not.toBeNull();
  await settle();
};
const pointer = (target: Element, type: string, clientY: number) =>
  flushSync(() => target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, clientY, pointerId: 1 })));

describe("pane 4 on a phone", () => {
  it("opens from one header button as a half-height modal sheet with its own history entry", async () => {
    await openSheet();
    expect(opener().getAttribute("aria-label")).toBe("Side pane");
    expect(opener().getAttribute("aria-expanded")).toBe("true");
    const dialog = sheet()!;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.getAttribute("aria-label")).toBe("Side pane: Screen");
    expect(dialog.dataset.panelSheet).toBe("half");
    expect(document.activeElement).toBe(dialog);
    expect(appRoot().inert).toBe(true);
    expect(window.history.state?.seiraSheet).toBe(true);
    expect(announced()).toBe("Screen is open in a sheet. Back closes it.");
    // The views are tabs inside the sheet; switching keeps it open.
    const views = [...dialog.querySelectorAll<HTMLButtonElement>("[data-panel-pane-button]")];
    expect(views.map((b) => b.getAttribute("aria-label"))).toEqual(["Screen", "Files", "Details", "Run log"]);
    click(button("details"));
    await settle();
    expect(sheet()!.getAttribute("aria-label")).toBe("Side pane: Details");
    // Tapping the handle switches between half and full height.
    click(sheet()!.querySelector("[data-panel-sheet-handle]"));
    expect(sheet()!.dataset.panelSheet).toBe("full");
    click(sheet()!.querySelector("[data-panel-sheet-handle]"));
    expect(sheet()!.dataset.panelSheet).toBe("half");
  });

  it.each([
    ["Esc", () => key(sheet()!, "Escape")],
    ["×", () => click(sheet()!.querySelector("[data-panel-sheet-close]"))],
    ["a tap above it", () => click(document.querySelector("[data-panel-sheet-backdrop]"))],
    ["a swipe down", () => { const handle = sheet()!.querySelector("[data-panel-sheet-handle]")!; pointer(handle, "pointerdown", 400); pointer(handle, "pointerup", 520); }],
  ])("closes with %s, drops its history entry and gives focus back to its opener", async (_name, close) => {
    await openSheet();
    close();
    await settle();
    expect(sheet()).toBeNull();
    expect(appRoot().inert).toBe(false);
    expect(document.activeElement).toBe(opener());
    await drain();
    expect(JSON.stringify(window.history.state)).toBe(before);
  });

  it("closes with the phone's Back first, and stays on the chat", async () => {
    await openSheet();
    await new Promise<void>((resolve) => { window.addEventListener("popstate", () => resolve(), { once: true }); window.history.back(); });
    await settle();
    expect(sheet()).toBeNull();
    expect(document.activeElement).toBe(opener());
    expect(document.querySelector("main[data-look=chat]")).not.toBeNull();
    await drain();
    expect(JSON.stringify(window.history.state)).toBe(before);
  });

  it("swiping up goes to full height, and swiping down from full goes back to half", async () => {
    await openSheet();
    const handle = sheet()!.querySelector("[data-panel-sheet-handle]")!;
    pointer(handle, "pointerdown", 400);
    pointer(handle, "pointerup", 300);
    expect(sheet()!.dataset.panelSheet).toBe("full");
    pointer(handle, "pointerdown", 100);
    pointer(handle, "pointerup", 200);
    expect(sheet()!.dataset.panelSheet).toBe("half");
  });
});
