// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, InstanceInfo } from "@/state/store";

vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));

const stored = new Map<string, string>([["seira-skin", "midnight"]]);
vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, String(value)),
  removeItem: (key: string) => void stored.delete(key) });
const { BotDock } = await import("./BotDock");
const { BotEditorStore, initialState } = await import("@/state/store");
const { LAST_THREAD_KEY } = await import("@/lib/last-thread");
const { setLocale, t } = await import("@/lib/i18n");

const bot = (id: string, name: string, extra: Partial<Bot> = {}): Bot => ({
  id, threadId: `${id}-main`, name, title: "", description: "", color: "green", notifications: true, unread: false, busy: false, messages: [],
  pinned: true, modelSelection: { instanceId: "test", model: "m" }, tasks: [{ threadId: `${id}-main`, title: "Main", createdAt: 1 }, { threadId: `${id}-two`, title: "Two", createdAt: 2 }], ...extra,
} as unknown as Bot);

const state = (bots: Bot[], selectedId = "atlas", activeView: AppState["activeView"] = "chat"): AppState => ({
  ...initialState, connected: true, selectedId, activeView, bots,
  instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" } } as InstanceInfo],
});

let root: Root;
const dispatch = vi.fn();
function draw(bots: Bot[], selectedId = "atlas", activeView: AppState["activeView"] = "chat") {
  const value = { state: state(bots, selectedId, activeView), dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  flushSync(() => root.render(createElement(BotEditorStore, { value, children: createElement(BotDock, { bots }) })));
}
const dock = () => document.querySelector<HTMLElement>("[data-bot-dock]");
const items = () => [...document.querySelectorAll<HTMLButtonElement>("[data-bot-dock-item]")];

beforeAll(() => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  setLocale("en");
  const container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterAll(() => {
  root.unmount();
  vi.unstubAllGlobals();
});
beforeEach(() => {
  dispatch.mockClear();
  stored.delete(LAST_THREAD_KEY);
});

describe("the pinned bot dock", () => {
  it("draws nothing when no bot is listed", () => {
    draw([]);
    expect(dock()).toBeNull();
  });

  it("is a named landmark with one button per bot, in the order given", () => {
    draw([bot("atlas", "Atlas"), bot("nova", "Nova"), bot("kai", "Kai")]);
    expect(dock()!.tagName).toBe("ASIDE");
    expect(dock()!.getAttribute("aria-label")).toBe(t("botDock.aria"));
    expect(items().map((item) => item.dataset.botDockItem)).toEqual(["atlas", "nova", "kai"]);
    expect(items().every((item) => item.tagName === "BUTTON" && item.type === "button")).toBe(true);
    expect(items().map((item) => item.getAttribute("aria-label"))).toEqual(["Atlas", "Nova", "Kai"]);
    expect(items().map((item) => item.title)).toEqual(["Atlas", "Nova", "Kai"]);
    expect(dock()!.querySelectorAll("ul > li")).toHaveLength(3);
  });

  it("marks only the open chat as the current page", () => {
    draw([bot("atlas", "Atlas"), bot("nova", "Nova")], "nova");
    expect(items().map((item) => item.getAttribute("aria-current"))).toEqual([null, "page"]);
    draw([bot("atlas", "Atlas"), bot("nova", "Nova")], "nova", "files");
    expect(items().map((item) => item.getAttribute("aria-current"))).toEqual([null, null]);
  });

  it("shows what the left circles show: waiting, working and unread, in the name of the button", () => {
    draw([
      bot("waiting", "Waiting", { activity: "waiting-on-you" }),
      bot("working", "Working", { busy: true }),
      bot("fresh", "Fresh", { tasks: [{ threadId: "fresh-main", title: "Main", createdAt: 1, unread: true }] as Bot["tasks"] }),
      bot("calm", "Calm"),
    ]);
    expect(items().map((item) => item.getAttribute("aria-label"))).toEqual([
      `Waiting · ${t("sidebar.preview.waiting")}`,
      `Working · ${t("chat.activity.working")}`,
      `Fresh · ${t("task.unread")}`,
      "Calm",
    ]);
    const marks = (item: HTMLElement) => [...item.querySelectorAll<HTMLElement>("[data-testid]")].map((mark) => mark.dataset.testid);
    expect(items().map(marks)).toEqual([["waiting-dot"], ["working-dot"], ["unread-dot"], []]);
    expect(items().every((item) => [...item.querySelectorAll("[data-testid]")].every((mark) => mark.getAttribute("aria-hidden") === "true"))).toBe(true);
  });

  it("opens the bot's chat on a click, as a left circle does", () => {
    draw([bot("atlas", "Atlas"), bot("nova", "Nova")]);
    flushSync(() => items()[1]!.click());
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch).toHaveBeenCalledWith({ type: "select", id: "nova" });
  });

  it("returns to the thread last open with that bot", () => {
    stored.set(LAST_THREAD_KEY, JSON.stringify({ nova: "nova-two" }));
    draw([bot("atlas", "Atlas"), bot("nova", "Nova")]);
    flushSync(() => items()[1]!.click());
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(dispatch.mock.calls[0]![0]).toMatchObject({ botId: "nova", threadId: "nova-two" });
  });

  it("only shows bots: no drag, no menu, no rename", () => {
    draw([bot("atlas", "Atlas"), bot("nova", "Nova")]);
    for (const item of items()) {
      expect(item.getAttribute("draggable")).toBeNull();
      expect(item.getAttribute("aria-keyshortcuts")).toBeNull();
      const menu = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      item.dispatchEvent(menu);
      expect(menu.defaultPrevented).toBe(false);
    }
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("keeps a long name to the button's name and tooltip, and a long list in a scrolling strip", () => {
    const long = "A".repeat(60);
    draw(Array.from({ length: 40 }, (_, index) => bot(`b${index}`, index === 0 ? long : `Bot ${index}`)));
    expect(items()).toHaveLength(40);
    expect(items()[0]!.getAttribute("aria-label")).toBe(long);
    expect(items()[0]!.title).toBe(long);
    expect(dock()!.querySelector("[data-bot-dock-list]")!.className).toContain("overflow-y-auto");
    expect(dock()!.className).toContain("border-s-");
    expect(dock()!.lastElementChild!.hasAttribute("data-bot-dock-hide")).toBe(true);
  });
});

describe("hiding the pinned bot dock", () => {
  type Prefs = typeof import("@/lib/sidebar-preferences");
  type Rows = typeof import("./AppSettingsRows");
  type Dock = typeof import("./BotDock");
  type Store = typeof import("@/state/store");
  const bots = [bot("atlas", "Atlas"), bot("nova", "Nova")];
  const hide = () => document.querySelector<HTMLButtonElement>("[data-bot-dock-hide]");
  const settingSwitch = () => document.querySelector<HTMLButtonElement>(`button[role="switch"][aria-label="${t("settings.botDock.title")}"]`);

  function drawApp(prefs: Prefs, rows: Rows, dockModule: Dock, store: Store) {
    const Gate = () => (prefs.useBotDock() ? createElement(dockModule.BotDock, { bots }) : null);
    const value = { state: state(bots), dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
    flushSync(() => root.render(createElement(store.BotEditorStore, { value, children: [createElement(rows.BotDockRow, { key: "row" }), createElement(Gate, { key: "gate" })] })));
  }
  const fresh = async (): Promise<[Prefs, Rows, Dock, Store]> => {
    vi.resetModules();
    const i18n = await import("@/lib/i18n");
    i18n.setLocale("en");
    return [await import("@/lib/sidebar-preferences"), await import("./AppSettingsRows"), await import("./BotDock"), await import("@/state/store")];
  };

  it("has a labeled hide button with a hint that names where to turn the strip on again", () => {
    draw(bots);
    expect(hide()!.type).toBe("button");
    expect(hide()!.getAttribute("aria-label")).toBe(t("botDock.hide"));
    expect(hide()!.title).toBe(t("botDock.hideHint"));
    expect(t("botDock.hideHint")).toContain("Settings → Appearance");
    expect(hide()!.querySelector("svg")!.getAttribute("aria-hidden")).toBe("true");
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("hides the strip, keeps it hidden after a restart, and Settings shows it again", async () => {
    const live = await import("@/lib/sidebar-preferences");
    live.setBotDock(true);
    drawApp(live, await import("./AppSettingsRows"), await import("./BotDock"), await import("@/state/store"));
    expect(dock()).not.toBeNull();
    expect(settingSwitch()!.getAttribute("aria-checked")).toBe("true");

    flushSync(() => hide()!.click());
    expect(dock()).toBeNull();
    expect(stored.get(live.BOT_DOCK_KEY)).toBe("false");
    expect(settingSwitch()!.getAttribute("aria-checked")).toBe("false");
    expect(dispatch).not.toHaveBeenCalled();

    flushSync(() => root.render(null));
    const [prefs, rows, dockModule, store] = await fresh();
    expect(prefs.loadBotDock()).toBe(false);
    drawApp(prefs, rows, dockModule, store);
    expect(dock()).toBeNull();
    expect(settingSwitch()!.getAttribute("aria-checked")).toBe("false");

    flushSync(() => settingSwitch()!.click());
    expect(dock()).not.toBeNull();
    expect(stored.get(prefs.BOT_DOCK_KEY)).toBe("true");
    flushSync(() => root.render(null));
  });
});
