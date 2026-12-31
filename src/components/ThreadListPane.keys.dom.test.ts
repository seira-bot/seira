// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, InstanceInfo, Task } from "@/state/store";

vi.mock("./DesktopCapabilities", async (importOriginal) => ({
  ...await importOriginal<typeof import("./DesktopCapabilities")>(),
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false } }, ready: true }),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => true }));

const stored = new Map<string, string>([["seira-skin", "midnight"]]);
vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, String(value)),
  removeItem: (key: string) => void stored.delete(key) });
const { setInterfaceMode } = await import("@/lib/interface-mode");
const { ThreadListPane, ThreadListRail } = await import("./ThreadListPane");
const { BotEditorStore, initialState } = await import("@/state/store");
const { clearToast, getPowerToast } = await import("@/lib/power");
const { setSingleKeyShortcuts } = await import("@/lib/single-key-shortcuts");
const { setLocale, t } = await import("@/lib/i18n");

const NOW = Date.now();
const thread = (threadId: string, title: string, extra: Partial<Task> = {}): Task =>
  ({ threadId, title, createdAt: NOW - 90_000_000, busy: false, modelSelection: { instanceId: "test", model: "m" }, approvalMode: "ask", ...extra } as Task);

const nova = {
  id: "nova", threadId: "n-open", name: "Nova", title: "", description: "", color: "green", section: "Sales",
  notifications: true, unread: false, busy: false, messages: [], modelSelection: { instanceId: "test", model: "m" }, projects: [],
  tasks: [
    thread("n-pin", "Pinned plan", { updatedAt: NOW - 60_000, pinned: true }),
    thread("n-open", "Weekly notes", { updatedAt: NOW - 60_000 }),
    thread("n-beta", "beta plan", { updatedAt: NOW - 12 * 60_000, unread: true }),
    thread("n-alpha", "Alpha report", { updatedAt: NOW - 180 * 60_000 }),
    thread("n-run", "Drafting", { updatedAt: NOW - 240_000, busy: true }),
    thread("n-arch", "Archived one", { updatedAt: NOW - 300_000, archivedAt: NOW - 200_000 }),
  ],
} as unknown as Bot;

const state = (): AppState => ({
  ...initialState, connected: true, selectedId: "nova", activeView: "chat", bots: [nova], groups: [], sections: ["Sales"],
  instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" } } as InstanceInfo],
});

let root: Root;
const dispatch = vi.fn();
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
async function draw() {
  const value = { state: state(), dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  flushSync(() => root.render(createElement(BotEditorStore, { value, children: createElement(ThreadListPane, { owner: nova }) })));
  for (let i = 0; i < 3; i++) await settle();
}
const pane = () => document.querySelector<HTMLElement>('[data-panel-pane="threads"]')!;
const listbox = () => pane().querySelector<HTMLElement>('[role="listbox"]')!;
const options = () => [...listbox().querySelectorAll<HTMLElement>('[role="option"]')];
const row = (threadId: string) => document.querySelector<HTMLElement>(`[data-panel-thread="${threadId}"]`)!;
const stops = () => options().filter((option) => option.tabIndex === 0).map((option) => option.dataset.panelThread);
const search = () => document.querySelector<HTMLInputElement>("[data-panel-search]")!;
const click = (element: Element | null | undefined) => flushSync(() => (element as HTMLElement).click());
const key = (element: Element, init: KeyboardEventInit) => {
  const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
  flushSync(() => element.dispatchEvent(event));
  return event;
};
const focus = (element: HTMLElement) => flushSync(() => element.focus());
const newThreads = () => dispatch.mock.calls.filter(([action]) => action.type === "newTask");

beforeAll(() => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.startsWith("(min-width"), media: query, addEventListener: () => {}, removeEventListener: () => {} }));
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => setTimeout(() => run(0), 0));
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
  flushSync(() => root.render(null));
  dispatch.mockClear();
  clearToast();
  setSingleKeyShortcuts(true);
  setInterfaceMode("panel");
});

describe("Panel pane 2 as a listbox", () => {
  it("names each option with its title, status, time, unread and pinned", async () => {
    await draw();
    expect(row("n-beta").getAttribute("aria-label")).toBe("beta plan, Idle, 12 minutes ago, Unread answer");
    expect(row("n-pin").getAttribute("aria-label")).toBe("Pinned plan, Idle, 1 minute ago, pinned");
    expect(row("n-run").getAttribute("aria-label")).toMatch(/^Drafting, Running, 4 minutes ago$/);
    expect(row("n-open").getAttribute("aria-selected")).toBe("true");
    expect(row("n-beta").getAttribute("aria-selected")).toBe("false");
  });

  it("keeps the hover icons out of the Tab order and the accessibility tree", async () => {
    await draw();
    const actions = row("n-alpha").parentElement!.querySelector<HTMLElement>("[data-panel-row-actions]")!;
    expect(actions.getAttribute("aria-hidden")).toBe("true");
    expect([...actions.querySelectorAll("button")].map((button) => button.tabIndex)).toEqual([-1, -1, -1]);
  });

  it("has one Tab stop, on the open thread, and ↑/↓/Home/End move it across the groups", async () => {
    await draw();
    const order = options().map((option) => option.dataset.panelThread);
    expect(order).toEqual(["n-pin", "n-run", "n-open", "n-beta", "n-alpha"]);
    expect(stops()).toEqual(["n-open"]);
    focus(row("n-open"));
    expect(key(row("n-open"), { key: "ArrowDown" }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(row("n-beta"));
    expect(stops()).toEqual(["n-beta"]);
    key(row("n-beta"), { key: "Home" });
    expect(document.activeElement).toBe(row("n-pin"));
    key(row("n-pin"), { key: "ArrowUp" });
    expect(document.activeElement).toBe(row("n-pin"));
    key(row("n-pin"), { key: "ArrowDown" });
    expect(document.activeElement).toBe(row("n-run"));
    key(row("n-run"), { key: "End" });
    expect(document.activeElement).toBe(row("n-alpha"));
    expect(stops()).toEqual(["n-alpha"]);
  });

  it("leaves Alt with the arrows to the thread keys", async () => {
    await draw();
    focus(row("n-open"));
    expect(key(row("n-open"), { key: "ArrowDown", altKey: true }).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(row("n-open"));
  });

  it("gives the folded Archived list its own listbox with one Tab stop", async () => {
    await draw();
    click(document.querySelector('[data-panel-section="archived"] button'));
    const archived = document.querySelector<HTMLElement>('[data-panel-section="archived"] [role="listbox"]')!;
    expect([...archived.querySelectorAll<HTMLElement>('[role="option"]')].map((option) => option.tabIndex)).toEqual([0]);
    expect(stops()).toEqual(["n-open"]);
  });

  it("says an empty search in a status message outside the listbox", async () => {
    await draw();
    flushSync(() => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(search(), "zzz");
      search().dispatchEvent(new Event("input", { bubbles: true }));
    });
    const status = pane().querySelector<HTMLElement>('[role="status"]')!;
    expect(status.textContent).toBe(t("panel.search.empty"));
    expect(status.closest('[role="listbox"]')).toBeNull();
    expect(pane().querySelector('[role="listbox"]')).toBeNull();
  });
});

describe("Panel pane 2 single keys", () => {
  it("starts a new thread with N while pane 2 has focus, and announces the key on New thread only", async () => {
    await draw();
    expect(document.querySelector("[data-panel-new-thread]")!.getAttribute("aria-keyshortcuts")).toBe("N");
    expect(listbox().hasAttribute("aria-keyshortcuts")).toBe(false);
    expect(search().getAttribute("aria-keyshortcuts")).toBe("/");
    focus(row("n-alpha"));
    expect(key(row("n-alpha"), { key: "n", code: "KeyN" }).defaultPrevented).toBe(true);
    expect(newThreads()).toEqual([[{ type: "newTask", botId: "nova" }]]);
  });

  it("never fires N while you type, with a modifier, or outside pane 2", async () => {
    await draw();
    key(search(), { key: "n", code: "KeyN" });
    key(row("n-alpha"), { key: "n", code: "KeyN", ctrlKey: true });
    key(row("n-alpha"), { key: "N", code: "KeyN", shiftKey: true });
    key(document.body, { key: "n", code: "KeyN" });
    expect(newThreads()).toEqual([]);
  });

  it("puts focus in Search threads with /, but not from a text box", async () => {
    await draw();
    const box = document.createElement("textarea");
    document.body.append(box);
    focus(box);
    expect(key(box, { key: "/" }).defaultPrevented).toBe(false);
    expect(document.activeElement).toBe(box);
    box.remove();
    expect(key(document.body, { key: "/" }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(search());
  });

  it("turns N and / off with the Single-key shortcuts switch", async () => {
    await draw();
    flushSync(() => setSingleKeyShortcuts(false));
    expect(document.querySelector("[data-panel-new-thread]")!.hasAttribute("aria-keyshortcuts")).toBe(false);
    expect(search().hasAttribute("aria-keyshortcuts")).toBe(false);
    key(row("n-alpha"), { key: "n", code: "KeyN" });
    key(document.body, { key: "/" });
    expect(newThreads()).toEqual([]);
    expect(document.activeElement).not.toBe(search());
  });
});

describe("Panel pane 2 focus", () => {
  it("puts focus back on the row after Undo", async () => {
    await draw();
    click(row("n-alpha").parentElement!.querySelector("[data-panel-row-archive]"));
    await settle();
    focus(search());
    flushSync(() => getPowerToast()!.actions[0]!.run());
    await settle();
    expect(document.activeElement).toBe(row("n-alpha"));
  });

  it("puts focus on Select after leaving select mode with Done", async () => {
    await draw();
    click(document.querySelector("[data-panel-select]"));
    const done = document.querySelector<HTMLElement>("[data-panel-select-done]")!;
    focus(done);
    click(done);
    expect(document.activeElement).toBe(document.querySelector("[data-panel-select]"));
  });
});

describe("Panel pane 2 text size and targets", () => {
  it("sizes its text in rem, so a larger browser font makes it bigger", async () => {
    await draw();
    click(document.querySelector('[data-panel-section="archived"] button'));
    const px = [...pane().querySelectorAll<HTMLElement>("*")].filter((el) => /\btext-\[\d+px\]/.test(el.getAttribute("class") ?? ""));
    expect(px).toEqual([]);
  });

  it("gives the rail's show button a 28 px target", () => {
    flushSync(() => root.render(createElement(ThreadListRail)));
    expect(document.querySelector('[data-panel-pane="threads-rail"] button')!.className.split(" ")).toContain("size-7");
  });
});
