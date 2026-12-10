// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { LONG_PRESS_MS } from "./tile-long-press";
import { initialState, type Action, type Bot } from "@/state/store";

vi.mock("@/lib/interface-mode", async (original) => ({
  ...await original<typeof import("@/lib/interface-mode")>(),
  useAdvancedMode: () => false,
}));
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({}) }));

import { botRowProps } from "./Sidebar";
import { SidebarBotTile } from "./SidebarTiles";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot = (extra: Partial<Bot> = {}): Bot => ({
  id: "seira", threadId: "main", mainThreadId: "main", name: "Seira", title: "", description: "", notifications: true, color: "chrome",
  unread: false, modelSelection: { instanceId: "fake", model: "m" }, messages: [],
  tasks: [
    { threadId: "main", title: "Main", createdAt: 1 },
    { threadId: "work", title: "Work", createdAt: 5, updatedAt: 50, unread: true },
    { threadId: "old", title: "Old plan", createdAt: 2, updatedAt: 20 },
    { threadId: "run", title: "Nightly run", createdAt: 3, updatedAt: 99, routineRunId: "r1" },
  ],
  ...extra,
});
const dispatch = vi.fn<(action: Action) => void>();
const onMenu = vi.fn();
let host: HTMLElement;
let root: Root;

const mount = async (candidate: Bot) => {
  const props = botRowProps({ ...initialState, bots: [candidate], selectedId: "", activeView: "chat" }, dispatch, candidate, { density: "comfortable", query: "", onMenu });
  await act(async () => { root.render(createElement(SidebarBotTile, props)); });
};
const tile = () => host.querySelector<HTMLElement>("[data-sidebar-tile]")!;
const sheet = () => document.querySelector<HTMLElement>("[data-bot-threads-sheet]:not([inert])");
const items = () => [...sheet()!.querySelectorAll<HTMLElement>("[role=menuitem]:not([data-peek-action])")].map((item) => item.textContent);

beforeEach(() => {
  vi.useFakeTimers();
  dispatch.mockClear();
  onMenu.mockClear();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { root.unmount(); });
  document.body.innerHTML = "";
  vi.useRealTimers();
});

describe("a bot tile's thread menu", () => {
  it("opens on a right-click with New thread, recent threads and All threads…, and not the page's own menu", async () => {
    await mount(bot());
    const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
    await act(async () => { tile().dispatchEvent(event); });
    expect(event.defaultPrevented).toBe(true);
    expect(sheet()).not.toBeNull();
    const rows = items();
    expect(rows[0]).toBe("New thread");
    expect(rows.some((row) => row?.startsWith("Work"))).toBe(true);
    expect(rows.some((row) => row?.startsWith("Old plan"))).toBe(true);
    expect(rows).toContain("All threads…");
    expect(onMenu).not.toHaveBeenCalled();
  });

  it("opens on a press held half a second, and the click that ends it does not open the bot", async () => {
    await mount(bot());
    await act(async () => { tile().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", clientX: 5, clientY: 5 })); });
    expect(sheet()).toBeNull();
    await act(async () => { vi.advanceTimersByTime(LONG_PRESS_MS + 10); });
    expect(sheet()).not.toBeNull();
    await act(async () => { tile().dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch" })); tile().click(); });
    expect(dispatch).not.toHaveBeenCalledWith({ type: "select", id: "seira" });
  });

  it("does not open when the finger moves away or lifts early", async () => {
    await mount(bot());
    await act(async () => { tile().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", clientX: 5, clientY: 5 })); });
    await act(async () => { tile().dispatchEvent(new PointerEvent("pointermove", { bubbles: true, pointerType: "touch", clientX: 40, clientY: 5 })); vi.advanceTimersByTime(LONG_PRESS_MS + 10); });
    expect(sheet()).toBeNull();
  });

  it("opens from the chevron, and a click on the chevron does not open the bot", async () => {
    await mount(bot());
    const chevron = tile().querySelector<HTMLButtonElement>("[data-bot-threads-peek]")!;
    await act(async () => { chevron.click(); });
    expect(sheet()).not.toBeNull();
    expect(dispatch).not.toHaveBeenCalledWith({ type: "select", id: "seira" });
  });

  it("starts a new thread with the bot from its first row, and opens a recent thread from the others", async () => {
    await mount(bot());
    await act(async () => { tile().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
    await act(async () => { sheet()!.querySelector<HTMLElement>("[role=menuitem]")!.click(); });
    expect(dispatch).toHaveBeenCalledWith({ type: "newTask", botId: "seira" });
    expect(dispatch).not.toHaveBeenCalledWith({ type: "select", id: "seira" });

    await act(async () => { tile().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
    await act(async () => { sheet()!.querySelector<HTMLElement>('[data-peek-thread="old"]')!.click(); });
    expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "seira", threadId: "old" });
  });

  it("lists every thread, newest first and without routine runs, under All threads…", async () => {
    await mount(bot());
    await act(async () => { tile().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
    await act(async () => { sheet()!.querySelector<HTMLElement>("[data-peek-all-threads]")!.click(); });
    const all = [...sheet()!.querySelectorAll<HTMLElement>("[data-peek-all] [data-peek-thread]")].map((row) => row.getAttribute("data-peek-thread"));
    expect(all).toEqual(["work", "old", "main"]);
    expect(sheet()!.querySelector("[data-peek-all]")!.className).toContain("overflow-y-auto");
    await act(async () => { sheet()!.querySelector<HTMLElement>('[data-peek-all] [data-peek-thread="old"]')!.click(); });
    expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "seira", threadId: "old" });
    expect(sheet()).toBeNull();
  });

  it("keeps the bot's own actions one row away", async () => {
    await mount(bot());
    await act(async () => { tile().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
    await act(async () => { sheet()!.querySelector<HTMLElement>("[data-peek-bot-actions]")!.click(); });
    expect(onMenu).toHaveBeenCalledWith(expect.objectContaining({ botId: "seira" }));
  });

  it("offers the menu on a bot with a single thread", async () => {
    await mount(bot({ tasks: [{ threadId: "main", title: "Main", createdAt: 1 }] }));
    await act(async () => { tile().dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true })); });
    const rows = items();
    expect(rows).toHaveLength(4);
    expect([rows[0], rows[1]!.startsWith("Main"), rows[2], rows[3]]).toEqual(["New thread", true, "All threads…", "Actions for Seira"]);
  });
});

const key = (target: Element, init: KeyboardEventInit) => act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });
const firstItem = () => sheet()!.querySelector<HTMLElement>("[role=menuitem]")!;

describe("a bot tile's thread menu from the keyboard", () => {
  for (const [name, init] of [["the ContextMenu key", { key: "ContextMenu" }], ["Shift+F10", { key: "F10", shiftKey: true }]] as const) {
    it(`opens with ${name}, puts focus on the first item and gives it back to the tile on Escape`, async () => {
      await mount(bot());
      tile().focus();
      await key(tile(), init);
      expect(sheet()).not.toBeNull();
      expect(document.activeElement).toBe(firstItem());
      await key(firstItem(), { key: "Escape" });
      expect(sheet()).toBeNull();
      expect(document.activeElement).toBe(tile());
    });
  }

  it("keeps focus inside the menu when All threads… and the way back are chosen", async () => {
    await mount(bot());
    tile().focus();
    await key(tile(), { key: "ContextMenu" });
    const all = sheet()!.querySelector<HTMLElement>("[data-peek-all-threads]")!;
    all.focus();
    await act(async () => { all.click(); });
    expect(sheet()!.querySelector("[data-peek-all]")).not.toBeNull();
    expect(sheet()!.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(firstItem());
    await act(async () => { firstItem().click(); });
    expect(sheet()!.querySelector("[data-peek-all]")).toBeNull();
    expect(sheet()!.contains(document.activeElement)).toBe(true);
    expect(document.activeElement).toBe(firstItem());
  });
});

describe("a bot tile's controls", () => {
  it("keep the badge and the chevron beside the tile's button, not inside it", async () => {
    await mount(bot());
    const badge = host.querySelector("[data-bot-mark-badge]")!;
    const chevron = host.querySelector("[data-bot-threads-peek]")!;
    expect(tile().getAttribute("role")).toBe("button");
    expect(tile().contains(badge)).toBe(false);
    expect(tile().contains(chevron)).toBe(false);
    expect(tile().parentElement!.contains(badge) && tile().parentElement!.contains(chevron)).toBe(true);
  });
});

describe("a long press on a bot tile", () => {
  it("does not drop the next mouse click when no click ended the press", async () => {
    await mount(bot());
    await act(async () => { tile().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch", clientX: 5, clientY: 5 })); });
    await act(async () => { vi.advanceTimersByTime(LONG_PRESS_MS + 10); });
    await act(async () => { tile().dispatchEvent(new PointerEvent("pointercancel", { bubbles: true, pointerType: "touch" })); });
    await act(async () => { tile().dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "mouse" })); tile().click(); });
    expect(dispatch).toHaveBeenCalledWith({ type: "select", id: "seira" });
  });
});

describe("the badge on a bot tile", () => {
  it("opens the marked thread and leaves the bot's own click alone", async () => {
    await mount(bot());
    const badge = tile().querySelector<HTMLButtonElement>("[data-bot-mark-badge]")!;
    expect(badge.getAttribute("aria-label")).toBe("1 thread to check");
    await act(async () => { badge.click(); });
    expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "seira", threadId: "work" });
    expect(dispatch).not.toHaveBeenCalledWith({ type: "select", id: "seira" });
  });

  it("does not let Enter on the badge open the tile too", async () => {
    await mount(bot());
    const badge = tile().querySelector<HTMLButtonElement>("[data-bot-mark-badge]")!;
    await act(async () => { badge.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); });
    expect(dispatch).not.toHaveBeenCalled();
  });
});
