// @vitest-environment happy-dom
import { createElement, type ComponentProps } from "react";
import { createRoot } from "react-dom/client";
import { flushSync } from "react-dom";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { t } from "@/lib/i18n";
import { setInterfaceMode } from "@/lib/interface-mode-core";
import { paletteOptionId } from "@/lib/palette-a11y";
import { profileMenuItems } from "../SidebarProfileMenu";
import { CommandPalette, openCommandPalette } from "../CommandPalette";
import { SidebarPhoneBar } from "../SidebarPhoneBar";
import { PanelActivityPane } from "./PanelActivityPane";
import { ThreadListPane } from "../ThreadListPane";
import { StoreContext, type Bot } from "@/state/store";

type StoreValue = NonNullable<ComponentProps<typeof StoreContext>["value"]>;

const bot: Bot = {
  id: "bot-1",
  name: "Ada",
  activeTaskId: "t-1",
  tasks: [{ threadId: "t-1", title: "Main chat", updatedAt: 1 }],
  modelSelection: { instanceId: "claude" },
  messages: [],
} as unknown as Bot;

function makeState(): StoreValue["state"] {
  return {
    bots: [bot],
    groups: [],
    instances: [],
    selectedId: bot.id,
    activeView: "chat",
    pendingQueued: [],
    routines: [],
    webhooks: [],
    routineRuns: [],
    pluginsOpen: false,
    config: null,
  } as unknown as StoreValue["state"];
}

function mount(node: ReturnType<typeof createElement>) {
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  const value = {
    state: makeState(),
    dispatch: vi.fn(),
    flushBotPatches: vi.fn(),
    refreshInstances: vi.fn(),
    refreshModels: vi.fn(),
  } as unknown as StoreValue;
  flushSync(() => {
    root.render(createElement(StoreContext.Provider, { value }, node));
  });
  return {
    container,
    unmount: () => {
      flushSync(() => root.unmount());
      container.remove();
    },
  };
}

describe("Panel on a phone (390 px)", () => {
  beforeEach(() => {
    localStorage.clear();
    setInterfaceMode("panel");
    Object.defineProperty(window, "innerWidth", { configurable: true, writable: true, value: 390 });
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: query.includes("max-width: 767") || query.includes("max-width: 768"),
        media: query,
        addEventListener: () => {},
        removeEventListener: () => {},
        addListener: () => {},
        removeListener: () => {},
        dispatchEvent: () => false,
      }),
    });
  });

  afterEach(() => {
    document.body.innerHTML = "";
    vi.restoreAllMocks();
  });

  it("puts You and Search at the bottom of Places in Panel, leaving Simple/Advanced input intact", () => {
    const panelBar = mount(createElement(SidebarPhoneBar, { query: "", onQuery: () => {}, panel: true }));
    try {
      const root = panelBar.container.querySelector('[data-sidebar-phone-bar="panel"]');
      expect(root).not.toBeNull();
      expect(root!.querySelector("[data-panel-phone-search]")).not.toBeNull();
      expect(root!.querySelector("input")).toBeNull();
      expect(root!.querySelector('[data-ui="sidebar.account"]')).not.toBeNull();
      expect(root!.querySelector(`[aria-label="${t("sidebar.tools")}"]`)).not.toBeNull();
    } finally {
      panelBar.unmount();
    }

    const defaultBar = mount(createElement(SidebarPhoneBar, { query: "", onQuery: () => {} }));
    try {
      expect(defaultBar.container.querySelector("input")).not.toBeNull();
      expect(defaultBar.container.querySelector("[data-panel-phone-search]")).toBeNull();
    } finally {
      defaultBar.unmount();
    }
  });

  it("places View as the first row in the You sheet when viewFirst is true", () => {
    const base = {
      phone: null,
      update: null,
      header: { name: "Ada", line: "Local", avatar: null, onOpen: () => {} },
      view: [{ key: "view", label: "View", onSelect: () => {} }],
      onSettings: () => {},
      onShortcuts: () => {},
      onAbout: () => {},
      onHelp: () => {},
      onFeedback: () => {},
    };
    const panelItems = profileMenuItems({ ...base, viewFirst: true });
    expect(panelItems[0]?.key).toBe("view");

    const defaultItems = profileMenuItems(base);
    expect(defaultItems[0]?.key).toBe("account");
  });

  it("shows Search in the phone Threads and Activity headers", () => {
    const threads = mount(createElement(ThreadListPane, { owner: bot, onBack: () => {}, onOpen: () => {} }));
    try {
      const search = threads.container.querySelector<HTMLButtonElement>("[data-panel-header-search]");
      expect(search).not.toBeNull();
      expect(search!.getAttribute("aria-label")).toBe(t("sidebar.searchAria"));
    } finally {
      threads.unmount();
    }

    const activity = mount(createElement(PanelActivityPane, { recent: [] }));
    try {
      const search = activity.container.querySelector<HTMLButtonElement>("[data-panel-header-search]");
      expect(search).not.toBeNull();
      expect(search!.className).toContain("max-md:flex");
    } finally {
      activity.unmount();
    }
  });

  it("opens the full-screen command palette with a Cancel button and finds View: Panel", () => {
    const palette = mount(createElement(CommandPalette));
    try {
      flushSync(() => openCommandPalette());
      const dialog = document.querySelector<HTMLElement>('[role="dialog"]');
      expect(dialog).not.toBeNull();
      expect(dialog!.className).toContain("max-md:h-full");

      const cancel = dialog!.querySelector<HTMLButtonElement>("[data-palette-cancel]");
      expect(cancel).not.toBeNull();
      expect(cancel!.textContent).toBe(t("common.cancel"));

      const input = dialog!.querySelector<HTMLInputElement>("input")!;
      flushSync(() => {
        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
        setter.call(input, "panel");
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
      const firstOption = dialog!.querySelector<HTMLElement>('[role="option"]');
      expect(firstOption?.id).toBe(paletteOptionId("action:view-panel"));

      flushSync(() => cancel!.click());
      expect(document.querySelector('[role="dialog"]')).toBeNull();
    } finally {
      palette.unmount();
    }
  });
});
