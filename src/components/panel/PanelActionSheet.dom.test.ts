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
const { clearToast, getPowerToast } = await import("@/lib/power");
const { LONG_PRESS_MS } = await import("../tile-long-press");
const { PanelHold } = await import("../onboarding/GuidedTour");
const { t } = await import("@/lib/i18n");
const { BotEditorStore, reducer } = await import("@/state/store");

const bot = (id: string, name: string, extra: Partial<Bot> = {}) => ({
  id, threadId: `${id}-main`, name, title: "", description: "", color: "green", notifications: true, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: "test", model: "m" },
  tasks: [{ threadId: `${id}-main`, title: "First", createdAt: 1 }, { threadId: `${id}-two`, title: "Second", createdAt: 2 }],
  ...extra,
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

const settle = async () => { for (let i = 0; i < 4; i += 1) await new Promise((resolve) => setTimeout(resolve, 0)); };
const drain = () => new Promise((resolve) => setTimeout(resolve, 30));
const mount = async (patch: Partial<AppState> = {}) => {
  const start: AppState = { ...initialState, connected: true, hydrated: true, selectedId: "atlas", activeView: "chat", bots: [bot("atlas", "Atlas"), bot("nova", "Nova"), bot("chief", "Chief", { chiefOfStaff: true })], groups: [room], ...patch };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  flushSync(() => root.render(createElement(Host, { start })));
  done = () => { flushSync(() => root.unmount()); container.remove(); };
  await settle();
};
const step = (pane: "owners" | "threads" | "chat") => window.history.replaceState({ seiraThreadPosition: { trail: "t", index: ["owners", "threads", "chat"].indexOf(pane) }, seiraPane: pane }, "", "/");
const find = (selector: string) => document.querySelector<HTMLElement>(selector);
const thread = (id: string) => find(`[data-panel-pane="threads"] [data-panel-thread="${id}"]`)!;
const owner = (id: string) => find(`[data-panel-row-button="${id}"]`)!;
const sheet = () => find('[role="dialog"][data-panel-action-sheet]');
const more = (row: HTMLElement) => row.parentElement!.querySelector<HTMLElement>('[aria-haspopup="menu"]')!;
const words = (menu: Element | null | undefined) => [...menu!.querySelectorAll("button")].map((item) => item.textContent);
const click = (element: Element | null | undefined) => flushSync(() => (element as HTMLElement).click());
const touch = (target: Element, type: string, x = 100, y = 100) =>
  flushSync(() => target.dispatchEvent(new PointerEvent(type, { bubbles: true, cancelable: true, pointerType: "touch", pointerId: 1, clientX: x, clientY: y })));
/** What a browser sends when the finger lifts: the pointer goes up, then a click on what is there. */
const lift = (from: Element, over: Element = from) => {
  touch(from, "pointerup");
  flushSync(() => over.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, detail: 1 })));
};
const wait = (ms: number) => flushSync(() => { vi.advanceTimersByTime(ms); });
const held = <T>(run: () => T): T => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try { return run(); } finally { vi.useRealTimers(); }
};
const hold = (row: Element) => held(() => { touch(row, "pointerdown"); wait(LONG_PRESS_MS); lift(row); });

beforeEach(() => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  vi.stubGlobal("matchMedia", (query: string) => {
    const min = /min-width:\s*(\d+)/.exec(query), max = /max-width:\s*([\d.]+)/.exec(query);
    const matches = min ? width >= Number(min[1]) : max ? width <= Number(max[1]) : false;
    return { matches, media: query, addEventListener: () => {}, removeEventListener: () => {} };
  });
  setPanelThreadListHidden(false);
  setInterfaceMode("panel");
  clearToast();
  step("threads");
});
afterEach(async () => {
  done();
  await drain();
  vi.unstubAllGlobals();
  width = 390;
});

describe("Panel's rows on a phone", () => {
  it("shows a 44 px ⋯ at full opacity on every thread, bot and group chat", async () => {
    await mount();
    const rows = [thread("atlas-main"), thread("atlas-two"), owner("atlas"), owner("nova"), owner("launch"), find('[data-sidebar-hero="chief"]')!];
    for (const row of rows) {
      const classes = more(row).className.split(/\s+/);
      expect(classes).toContain("size-11");
      expect(classes).toContain("flex");
      expect(classes.filter((name) => /^(hidden|opacity-(?!100)|pointer-events-none|size-(?!11))/.test(name))).toEqual([]);
    }
  });

  it("opens the desktop menu's own thread actions as a sheet with a title and Cancel", async () => {
    await mount();
    click(more(thread("atlas-two")));
    expect(sheet()!.getAttribute("aria-label")).toBe("Actions for Second");
    expect(sheet()!.getAttribute("aria-modal")).toBe("true");
    expect(sheet()!.querySelector("h2")!.textContent).toBe("Second");
    const onPhone = words(sheet()!.querySelector('[role="menu"]'));
    click(find("[data-panel-action-sheet-cancel]"));
    expect(sheet()).toBeNull();
    expect(document.activeElement).toBe(thread("atlas-two"));
    done();
    await drain();
    width = 1400;
    await mount();
    click(more(thread("atlas-two")) ?? thread("atlas-two").parentElement!.querySelector("[data-panel-row-menu]"));
    expect(sheet()).toBeNull();
    expect(words(find('[data-panel-thread-menu="atlas-two"]'))).toEqual(onPhone);
  });

  it.each([["bot", "nova", "Nova", "[data-bot-menu]"], ["group chat", "launch", "Launch", "[data-room-menu]"]])("opens the desktop menu's own %s actions", async (_kind, id, name, menu) => {
    step("owners");
    await mount();
    hold(owner(id));
    expect(sheet()!.querySelector("h2")!.textContent).toBe(name);
    const onPhone = words(sheet()!.querySelector('[role="menu"]'));
    done();
    await drain();
    width = 1400;
    await mount();
    click(more(owner(id)));
    expect(sheet()).toBeNull();
    expect(words(find(menu))).toEqual(onPhone);
  });

  it("opens the chief's actions when its picture is held", async () => {
    step("owners");
    await mount();
    hold(find('[data-sidebar-hero="chief"]')!);
    expect(sheet()!.querySelector("h2")!.textContent).toBe("Chief");
    expect(window.history.state.seiraPane).toBe("owners");
  });
});

describe("touch and hold", () => {
  it.each([["thread", "threads" as const, () => thread("atlas-two")], ["bot", "owners" as const, () => owner("nova")]])("opens a %s's sheet at 500 ms, and lifting the finger picks nothing", async (_kind, pane, row) => {
    step(pane);
    await mount();
    expect(LONG_PRESS_MS).toBe(500);
    held(() => {
      touch(row(), "pointerdown");
      wait(499);
      expect(sheet()).toBeNull();
      wait(1);
      expect(sheet()).not.toBeNull();
      lift(row());
    });
    await settle();
    expect(sheet()).not.toBeNull();
    expect(window.history.state.seiraPane).toBe(pane);
    expect(window.location.search).toBe("?bot=atlas&thread=atlas-main");
  });

  it("ignores the lift over an action or the backdrop, and takes the next tap", async () => {
    await mount();
    const row = thread("atlas-two");
    held(() => {
      touch(row, "pointerdown");
      wait(LONG_PRESS_MS);
      lift(row, find('[data-panel-action="pin"]')!);
      lift(row, find("[data-panel-action-sheet-backdrop]")!);
    });
    expect(sheet()).not.toBeNull();
    expect(thread("atlas-two").closest("[data-panel-section]")!.getAttribute("data-panel-section")).toBe("recent");
    const pin = find('[data-panel-action="pin"]')!;
    touch(pin, "pointerdown");
    lift(pin);
    await settle();
    expect(sheet()).toBeNull();
  });

  it("does not open twice when the browser sends its own context menu for the same hold", async () => {
    await mount();
    const row = thread("atlas-two");
    const contextMenu = () => {
      const event = new MouseEvent("contextmenu", { bubbles: true, cancelable: true });
      flushSync(() => row.dispatchEvent(event));
      return event.defaultPrevented;
    };
    held(() => {
      touch(row, "pointerdown");
      wait(400);
      expect(contextMenu()).toBe(true);
      const opened = sheet();
      expect(opened).not.toBeNull();
      wait(LONG_PRESS_MS);
      expect(sheet()).toBe(opened);
      lift(row);
    });
    expect(sheet()).not.toBeNull();
  });

  it.each([["thread", "threads" as const, () => thread("atlas-two")], ["bot", "owners" as const, () => owner("nova")]])("a move over 8 px cancels the hold on a %s, and the lift picks nothing", async (_kind, pane, row) => {
    step(pane);
    await mount();
    held(() => {
      touch(row(), "pointerdown", 100, 100);
      touch(row(), "pointermove", 100, 109);
      wait(LONG_PRESS_MS * 2);
      expect(sheet()).toBeNull();
      lift(row());
    });
    await settle();
    expect(window.history.state.seiraPane).toBe(pane);
    held(() => {
      touch(row(), "pointerdown", 100, 100);
      touch(row(), "pointermove", 100, 108);
      wait(LONG_PRESS_MS);
      lift(row());
    });
    expect(sheet()).not.toBeNull();
  });

  it.each([["thread", "threads" as const, () => thread("atlas-main")], ["bot", "owners" as const, () => owner("atlas")]])("a click without a finger still opens a %s after a scroll that ended without one", async (_kind, pane, row) => {
    step(pane);
    await mount();
    touch(row(), "pointerdown", 100, 100);
    touch(row(), "pointermove", 100, 140);
    touch(row(), "pointercancel");
    click(row());
    await settle();
    expect(find("main[data-look=chat]")).not.toBeNull();
  });

  it("still opens a thread on a tap, and holds nothing while several are selected", async () => {
    await mount();
    click(find("[data-panel-select]"));
    hold(thread("atlas-two"));
    expect(sheet()).toBeNull();
    click(find("[data-panel-select-done]"));
    const row = thread("atlas-two");
    touch(row, "pointerdown");
    lift(row);
    await settle();
    expect(thread("atlas-two")).toBeNull();
  });
});

describe("the sheet and the phone's steps", () => {
  it("closes with Back or Esc and stays on the step", async () => {
    await mount();
    const before = JSON.stringify(window.history.state);
    for (const close of [
      () => window.history.back(),
      () => flushSync(() => sheet()!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }))),
    ]) {
      click(more(thread("atlas-two")));
      expect(window.history.state.seiraSheet).toBe(true);
      close();
      await drain();
      expect(sheet()).toBeNull();
      expect(thread("atlas-two")).not.toBeNull();
      expect(JSON.stringify(window.history.state)).toBe(before);
    }
  });

  it("gives its history entry to the step that an action opens", async () => {
    // The app fetches the bot's panel on first use, which suspends the page: load it before the tap that counts.
    step("chat");
    await mount({ settingsOpen: true });
    await vi.waitFor(() => expect(find('[role="dialog"][data-panel-pane-tier="sheet"] [aria-label]')).not.toBeNull());
    await vi.waitFor(() => expect(find("main")).not.toBeNull());
    done();
    await drain();
    step("owners");
    await mount();
    hold(owner("nova"));
    const entries = window.history.length;
    const edit = [...sheet()!.querySelectorAll("button")].find((item) => item.textContent === t("sidebar.bot.editProfile"))!;
    touch(edit, "pointerdown");
    lift(edit);
    await vi.waitFor(() => expect(window.location.search).toBe("?bot=nova&thread=nova-main"));
    await drain();
    expect(sheet()).toBeNull();
    expect(window.history.state).toMatchObject({ seiraPane: "chat" });
    expect(window.history.state.seiraSheet).not.toBe("closing");
    expect(window.history.length).toBeLessThanOrEqual(entries + 2);
    // Back closes the side pane that the action opened, then walks the steps: no entry of the action sheet is left.
    for (const pane of ["chat", "threads", "owners"]) {
      window.history.back();
      await drain();
      expect(window.history.state.seiraPane).toBe(pane);
      expect(window.history.state.seiraSheet).toBeUndefined();
    }
  });

  it("keeps the person in the list after Archive, with Undo in the bar", async () => {
    await mount();
    click(more(thread("atlas-main")));
    click(find('[data-panel-action="archive"]'));
    await drain();
    expect(window.history.state.seiraPane).toBe("threads");
    expect(thread("atlas-main")).toBeNull();
    const bar = find("[data-power-toast]")!;
    expect(bar.textContent).toContain(getPowerToast()!.text);
    expect(bar.dataset.panelPhone).toBe("");
    expect(bar.inert).toBe(false);
    click(bar.querySelector("button"));
    await drain();
    expect(thread("atlas-main")).not.toBeNull();
  });
});

it.each(["simple", "advanced"] as const)("%s keeps its own menu on a phone", async (mode) => {
  setInterfaceMode(mode);
  step("owners");
  await mount();
  const row = find('[data-sidebar-hero="chief"]')!;
  hold(row);
  expect(sheet()).toBeNull();
  expect(more(row).className).toContain("size-8");
  click(more(row));
  expect(sheet()).toBeNull();
  expect(find('[data-bot-menu][role="menu"]')).not.toBeNull();
});

it.each([["panel", 390, true], ["panel", 1400, false], ["advanced", 390, false], ["simple", 390, false]] as const)("the tour's first card in %s at %i px mentions touch and hold: %s", (mode, at, says) => {
  width = at;
  setInterfaceMode(mode);
  done = () => {};
  const host = document.createElement("div");
  const root = createRoot(host);
  flushSync(() => root.render(createElement(PanelHold)));
  expect(host.textContent!.trim()).toBe(says ? t("onboarding.tour.panel-hold") : "");
  flushSync(() => root.unmount());
});
