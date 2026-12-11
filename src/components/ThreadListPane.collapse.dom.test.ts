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
const storage = { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, String(value)), removeItem: (key: string) => void stored.delete(key) };
vi.stubGlobal("localStorage", storage);
const { default: App } = await import("@/App");
const { setInterfaceMode } = await import("@/lib/interface-mode");
const { PANEL_THREAD_LIST_KEY } = await import("@/lib/panel-thread-list");
const { BotEditorStore } = await import("@/state/store");
const { t } = await import("@/lib/i18n");

const atlas = {
  id: "atlas", threadId: "a-main", name: "Atlas", title: "", description: "", color: "green", notifications: true, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "test", model: "m" }, tasks: [{ threadId: "a-main", title: "First", createdAt: 1 }, { threadId: "a-two", title: "Second", createdAt: 2 }],
} as unknown as Bot;

const mounted = () => {
  const state: AppState = { ...initialState, connected: true, hydrated: true, selectedId: "atlas", activeView: "chat", bots: [atlas] };
  const value = { state, dispatch: () => {}, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  flushSync(() => root.render(createElement(BotEditorStore, { value, children: createElement(App) })));
  return { container, done: () => { root.unmount(); container.remove(); } };
};
const click = (element: Element | null) => flushSync(() => (element as HTMLElement).click());

afterEach(() => {
  vi.unstubAllGlobals();
  stored.delete(PANEL_THREAD_LIST_KEY);
});

function setUp() {
  vi.stubGlobal("localStorage", storage);
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.startsWith("(min-width"), media: query, addEventListener: () => {}, removeEventListener: () => {} }));
  setInterfaceMode("panel");
}

describe("hiding the thread list", () => {
  it("shows the list with a hide button, and a rail with a named show button once hidden", () => {
    setUp();
    const { container, done } = mounted();
    try {
      const hide = container.querySelector(`[data-panel-pane="threads"] button[aria-label="${t("panel.hide")}"]`);
      expect(hide).not.toBeNull();
      click(hide);
      expect(container.querySelector('[data-panel-pane="threads"]')).toBeNull();
      expect(stored.get(PANEL_THREAD_LIST_KEY)).toBe("hidden");
      const show = container.querySelector('[data-panel-pane="threads-rail"] button');
      expect(show?.getAttribute("aria-label")).toBe(t("panel.show"));
      expect(show?.getAttribute("aria-expanded")).toBe("false");
      click(show);
      expect(container.querySelector('[data-panel-pane="threads"]')).not.toBeNull();
      expect(container.querySelector('[data-panel-pane="threads-rail"]')).toBeNull();
      expect(stored.has(PANEL_THREAD_LIST_KEY)).toBe(false);
    } finally {
      done();
    }
  });

  it("remembers the choice on this device across a fresh draw", () => {
    setUp();
    stored.set(PANEL_THREAD_LIST_KEY, "hidden");
    const { container, done } = mounted();
    try {
      expect(container.querySelector('[data-panel-pane="threads"]')).toBeNull();
      expect(container.querySelector('[data-panel-pane="threads-rail"]')).not.toBeNull();
    } finally {
      done();
    }
  });

  it("keeps the chat header thread switcher while the list is hidden", () => {
    setUp();
    stored.set(PANEL_THREAD_LIST_KEY, "hidden");
    const { container, done } = mounted();
    try {
      expect(container.querySelector('[data-panel-pane="threads"]')).toBeNull();
      expect(container.querySelector(`main[data-look="chat"] button[aria-label^="${t("task.switch")}"]`)).not.toBeNull();
    } finally {
      done();
    }
  });

  it("draws no rail outside Panel mode", () => {
    setUp();
    stored.set(PANEL_THREAD_LIST_KEY, "hidden");
    setInterfaceMode("advanced");
    const { container, done } = mounted();
    try {
      expect(container.querySelector('[data-panel-pane="threads-rail"]')).toBeNull();
    } finally {
      done();
    }
  });
});
