// @vitest-environment happy-dom
import { createElement, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initialState, type AppState, type Bot } from "@/state/store";

vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  StoreProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/lib/analytics", () => ({ initAnalytics: () => {}, track: () => {}, emailGateDone: () => true }));

const stored = new Map<string, string>([["seira-skin", "midnight"]]);
vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, String(value)), removeItem: (key: string) => void stored.delete(key) });
const { default: App } = await import("@/App");
const { setInterfaceMode } = await import("@/lib/interface-mode");
const { BotEditorStore } = await import("@/state/store");
const { setBotDock } = await import("@/lib/sidebar-preferences");

const atlas = {
  id: "atlas", threadId: "a-main", name: "Atlas", title: "", description: "", color: "green", notifications: true, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "test", model: "m" }, tasks: [{ threadId: "a-main", title: "First", createdAt: 1 }, { threadId: "a-two", title: "Second", createdAt: 2 }],
} as unknown as Bot;

const mounted = (bots: Bot[] = [atlas], overrides: Partial<AppState> = {}) => {
  const state: AppState = { ...initialState, connected: true, hydrated: true, selectedId: "atlas", activeView: "chat", bots, ...overrides };
  const value = { state, dispatch: () => {}, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  flushSync(() => root.render(createElement(BotEditorStore, { value, children: createElement(App) })));
  return { container, done: () => { root.unmount(); container.remove(); } };
};
const media = (wide: boolean) => vi.stubGlobal("matchMedia", (query: string) => ({ matches: wide ? query.startsWith("(min-width") : query.startsWith("(max-width"), media: query, addEventListener: () => {}, removeEventListener: () => {} }));

const mediaAt = (width: number) => vi.stubGlobal("matchMedia", (query: string) => {
  const min = /\(min-width: ([\d.]+)px\)/.exec(query);
  const max = /\(max-width: ([\d.]+)px\)/.exec(query);
  return { matches: min ? width >= Number(min[1]) : max ? width <= Number(max[1]) : false, media: query, addEventListener: () => {}, removeEventListener: () => {} };
});

afterEach(() => vi.unstubAllGlobals().valueOf());

describe("the Panel layout of the app", () => {
  it("draws the sidebar, the thread list and the chat side by side at desktop width", () => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    media(true);
    setInterfaceMode("panel");
    const { container, done } = mounted();
    try {
      const bot = container.querySelector('[data-sidebar-bot-row="atlas"]');
      const list = container.querySelector('[data-panel-pane="threads"]');
      const chat = container.querySelector('main[data-look="chat"]');
      expect({ bot: Boolean(bot), list: Boolean(list), chat: Boolean(chat) }).toEqual({ bot: true, list: true, chat: true });
      expect(bot!.compareDocumentPosition(list!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect(list!.compareDocumentPosition(chat!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    } finally {
      done();
    }
  });

  it("draws no thread list in Advanced mode or at a narrow width", () => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    media(true);
    setInterfaceMode("advanced");
    let view = mounted();
    expect(view.container.querySelector('[data-panel-pane="threads"]')).toBeNull();
    view.done();
    media(false);
    setInterfaceMode("panel");
    view = mounted();
    expect(view.container.querySelector('[data-panel-pane="threads"]')).toBeNull();
    view.done();
  });
});

describe("the pinned bot dock in the app", () => {
  const pinned = { ...atlas, pinned: true } as Bot;
  const place = (view: ReturnType<typeof mounted>) => {
    const dock = view.container.querySelector("[data-bot-dock]");
    const chat = view.container.querySelector('main[data-look="chat"]');
    return { dock, chat };
  };
  afterEach(() => setBotDock(false));

  it("draws nothing while the setting is off", () => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    media(true);
    setInterfaceMode("advanced");
    const view = mounted([pinned]);
    expect(place(view).dock).toBeNull();
    view.done();
  });

  it.each(["simple", "advanced", "panel"] as const)("draws the pinned bots after the chat in %s mode when the setting is on", (mode) => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    media(true);
    setBotDock(true);
    setInterfaceMode(mode);
    const view = mounted([pinned]);
    try {
      const { dock, chat } = place(view);
      expect(dock).not.toBeNull();
      expect(chat).not.toBeNull();
      expect(chat!.compareDocumentPosition(dock!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
      expect([...dock!.querySelectorAll("[data-bot-dock-item]")].map((item) => (item as HTMLElement).dataset.botDockItem)).toEqual(["atlas"]);
    } finally {
      view.done();
    }
  });

  it("draws no strip when no bot is pinned", () => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    media(true);
    setBotDock(true);
    setInterfaceMode("advanced");
    const view = mounted([atlas]);
    expect(place(view).dock).toBeNull();
    view.done();
  });

  it("draws no strip at a narrow width", () => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    media(false);
    setBotDock(true);
    setInterfaceMode("advanced");
    const view = mounted([pinned]);
    expect(place(view).dock).toBeNull();
    view.done();
  });

  it("draws no strip over a calendar view that takes the whole window", () => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    media(true);
    setBotDock(true);
    setInterfaceMode("advanced");
    const view = mounted([pinned], { activeView: "routines", routinesFocus: { ...initialState.routinesFocus, view: "calendar" } });
    try {
      expect(view.container.querySelector("[data-bot-dock]")).toBeNull();
    } finally {
      view.done();
    }
  });

  it("draws no strip while a side panel forces the sidebar to icons below 1280px, and draws it again once both fit", () => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    setBotDock(true);
    setInterfaceMode("advanced");
    mediaAt(1000);
    let view = mounted([pinned], { inspectorOpen: true });
    expect(place(view).dock).toBeNull();
    view.done();
    mediaAt(1400);
    view = mounted([pinned], { inspectorOpen: true });
    expect(place(view).dock).not.toBeNull();
    view.done();
  });

  it("keeps the chat clear of the strip in Panel mode: no strip below 1280px, a strip from 1280px", () => {
    vi.stubGlobal("fetch", () => new Promise(() => {}));
    setBotDock(true);
    setInterfaceMode("panel");
    mediaAt(840);
    let view = mounted([pinned]);
    // Below 1024 px the chat is a step of its own, with the way back to pane 2 beside it.
    expect(view.container.querySelector('[data-panel-step="chat"] [data-panel-step-back]')).not.toBeNull();
    expect(place(view).dock).toBeNull();
    view.done();
    mediaAt(1280);
    view = mounted([pinned]);
    expect(view.container.querySelector('[data-panel-pane="threads"]')).not.toBeNull();
    expect(place(view).dock).not.toBeNull();
    view.done();
  });
});
