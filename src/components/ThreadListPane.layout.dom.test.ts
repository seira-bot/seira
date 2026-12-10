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
const media = (wide: boolean) => vi.stubGlobal("matchMedia", (query: string) => ({ matches: wide ? query.startsWith("(min-width") : query.startsWith("(max-width"), media: query, addEventListener: () => {}, removeEventListener: () => {} }));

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
