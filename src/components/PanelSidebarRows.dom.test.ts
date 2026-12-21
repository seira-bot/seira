// @vitest-environment happy-dom
import { createElement, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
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
const { BotEditorStore } = await import("@/state/store");
const { openInbox, closeInbox, setInboxView } = await import("@/state/inbox");
const { inboxView } = await import("@/testing/inbox-fixture");

const at = Date.now() - 60_000;
const message = (id: string, text: string) => ({ id, role: "assistant", text, at, parentId: null });
const atlas = {
  id: "atlas", threadId: "atlas-main", name: "Atlas", title: "Writer", description: "", color: "green", notifications: true, unread: false, busy: true, activity: "working",
  messages: [message("a1", "Drafting the launch post now")], modelSelection: { instanceId: "test", model: "m" },
  tasks: [{ threadId: "atlas-main", title: "Launch post", createdAt: 1, busy: true, activity: "working" }, { threadId: "atlas-two", title: "Second", createdAt: 2 }],
} as unknown as Bot;
const nova = {
  id: "nova", threadId: "nova-main", name: "Nova", title: "", description: "", color: "blue", notifications: false, unread: true, busy: false,
  messages: [message("n1", "Which headline do you want?")], modelSelection: { instanceId: "test", model: "m" },
  tasks: [{ threadId: "nova-main", title: "Headlines", createdAt: 1, unread: true, activity: "waiting-on-you" }, { threadId: "nova-two", title: "Notes", createdAt: 2 }],
} as unknown as Bot;
const room = {
  id: "launch", threadId: "launch-main", name: "Launch room", memberIds: ["atlas", "nova"], unread: true, createdAt: 1, messages: [message("r1", "Kickoff notes")], members: [],
  tasks: [{ threadId: "launch-main", title: "Kickoff", createdAt: 1, unread: true }, { threadId: "launch-plan", title: "Plan", createdAt: 2 }],
} as unknown as Group;

const dispatch = vi.fn();
let root: Root | null = null, container: HTMLElement | null = null;
const render = (patch: Partial<AppState> = {}) => {
  const state: AppState = { ...initialState, connected: true, hydrated: true, selectedId: "atlas", activeView: "chat", bots: [atlas, nova], groups: [room], ...patch };
  const value = { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  if (!root) {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  }
  flushSync(() => root!.render(createElement(BotEditorStore, { value, children: createElement(App) })));
};
const setValue = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
  flushSync(() => input.dispatchEvent(new Event("input", { bubbles: true })));
};
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const rows = () => [...document.querySelectorAll<HTMLElement>("[data-panel-row]")];
const row = (id: string) => document.querySelector<HTMLElement>(`[data-panel-row-button="${id}"]`)!.closest<HTMLElement>("[data-panel-row]")!;
const paneOne = () => rows().map((element) => element.outerHTML).join("\n");
const STATUS_MARKS = ["working-dot", "waiting-dot", "unread-dot", "failed-dot", "teammate-wait-dot", "queued-dot"].map((id) => `[data-testid="${id}"]`).join(", ");

beforeEach(() => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.startsWith("(min-width"), media: query, addEventListener: () => {}, removeEventListener: () => {} }));
  dispatch.mockClear();
  setInterfaceMode("panel");
});
afterEach(() => {
  closeInbox();
  setInboxView(null);
  if (root) flushSync(() => root!.unmount());
  container?.remove();
  root = null;
  container = null;
  vi.unstubAllGlobals();
});

describe("Panel's pane 1 shows names, not status", () => {
  it("draws each bot and room as avatar, name, mute icon and waiting pill only", async () => {
    render();
    await settle();
    expect(rows().map((element) => element.getAttribute("data-panel-row"))).toEqual(expect.arrayContaining(["bot", "bot", "room"]));
    for (const element of rows()) {
      expect(element.querySelector(STATUS_MARKS)).toBeNull();
      expect(element.querySelector('[role="status"]')).toBeNull();
      expect(element.querySelector(".sr-only")).toBeNull();
      expect(element.querySelector("[data-panel-row-status], [data-panel-badge]")).toBeNull();
    }
    expect(row("atlas").textContent).toBe("Atlas");
    expect(row("atlas").textContent).not.toContain("Drafting");
    expect(row("nova").textContent).toBe("Nova1");
    expect(row("launch").textContent).toBe("Launch room");
  });

  it("makes an unread name bold, shows a bell-off while muted and an amber pill for threads waiting on you", async () => {
    render();
    await settle();
    const name = (id: string) => row(id).querySelector("[data-panel-row-name]")!;
    expect(name("nova").className).toContain("font-semibold");
    expect(name("atlas").className).not.toContain("font-semibold");
    expect(name("launch").className).toContain("font-semibold");
    expect(row("nova").querySelector("[data-panel-row-muted]")).not.toBeNull();
    expect(row("atlas").querySelector("[data-panel-row-muted]")).toBeNull();
    const pill = row("nova").querySelector("[data-panel-waiting-pill]")!;
    expect([pill.textContent, pill.getAttribute("aria-hidden"), pill.className.includes("bg-warning")]).toEqual(["1", "true", true]);
    expect(row("atlas").querySelector("[data-panel-waiting-pill]")).toBeNull();
  });

  it("names each row for screen readers with its waiting count, unread and mute", async () => {
    render();
    await settle();
    const label = (id: string) => document.querySelector(`[data-panel-row-button="${id}"]`)!.getAttribute("aria-label");
    expect(label("nova")).toBe("Nova, 1 waiting on you, unread, muted");
    expect(label("atlas")).toBe("Atlas");
    expect(label("launch")).toBe("Launch room, unread");
  });

  it("opens the bot menu from the row's ⋯", async () => {
    render();
    await settle();
    const more = row("nova").querySelector<HTMLElement>('[aria-label="Actions for Nova"]')!;
    flushSync(() => more.click());
    expect(document.querySelector('[role="menu"]')).not.toBeNull();
  });

  it("moves a bot with Alt+ArrowDown, as Advanced's rows do", async () => {
    render();
    await settle();
    const atlasRow = document.querySelector<HTMLElement>('[data-panel-row-button="atlas"]')!;
    expect(atlasRow.getAttribute("aria-keyshortcuts")).toBe("Alt+ArrowUp Alt+ArrowDown");
    expect(row("atlas").getAttribute("draggable")).toBe("true");
    dispatch.mockClear();
    flushSync(() => atlasRow.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", altKey: true, bubbles: true })));
    await settle();
    expect(dispatch.mock.calls.map(([action]) => action.type)).toContain("botsOrdered");
    const order = dispatch.mock.calls.find(([action]) => action.type === "botsOrdered")![0].botIds as string[];
    expect(order.indexOf("atlas")).toBeGreaterThan(order.indexOf("nova"));
  });

  it("renames a bot with a double-click on its name and keeps the name's look", async () => {
    render();
    await settle();
    const name = row("nova").querySelector<HTMLElement>('[data-panel-row-name] [role="button"]')!;
    expect(name.textContent).toBe("Nova");
    flushSync(() => name.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    const input = row("nova").querySelector<HTMLInputElement>("input")!;
    expect(input.value).toBe("Nova");
    expect(row("nova").querySelector("[data-panel-row-button]")!.getAttribute("role")).toBeNull();
    expect(row("nova").getAttribute("draggable")).toBeNull();
    setValue(input, "Nova Prime");
    dispatch.mockClear();
    flushSync(() => input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    expect(dispatch.mock.calls).toEqual([[{ type: "updateBot", botId: "nova", patch: { name: "Nova Prime" } }]]);
    expect(row("nova").querySelector("input")).toBeNull();
    expect(row("nova").querySelector("[data-panel-row-name]")!.className).toContain("font-semibold");
    expect(row("nova").querySelector("[data-panel-row-name]")!.className).toContain("opacity-60");
  });

  it("keeps Advanced's rows, previews and status marks", async () => {
    setInterfaceMode("advanced");
    render();
    await settle();
    expect(rows()).toHaveLength(0);
    expect(document.querySelector('[data-sidebar-bot-row="atlas"]')?.textContent).toContain("Working");
    expect(document.querySelector('[data-sidebar-bot-row="atlas"] [data-testid="working-dot"], [data-sidebar-bot-row="atlas"] .sr-only')).not.toBeNull();
  });
});

describe("pages keep Panel's pane 1", () => {
  it.each([
    ["Board", { activeView: "board" }],
    ["Automations", { activeView: "routines" }],
    ["the Automations calendar", { activeView: "routines", routinesFocus: { view: "calendar", nonce: 1 } }],
  ] as const)("leaves pane 1's DOM as it is on %s", async (_page, patch) => {
    render();
    await settle();
    const before = paneOne();
    expect(rows().length).toBe(3);
    render(patch as Partial<AppState>);
    await settle();
    expect(paneOne()).toBe(before);
  });

  it("leaves pane 1's DOM as it is while Inbox opens", async () => {
    // Wide enough that the docked Inbox leaves the chat its minimum width, so pane 1 has no reason to fold.
    vi.stubGlobal("innerWidth", 1920);
    setInboxView(inboxView());
    render();
    await settle();
    expect(document.querySelector("[data-inbox-panel]")).toBeNull();
    const before = paneOne();
    flushSync(() => openInbox());
    await vi.waitFor(() => expect(document.querySelector("[data-inbox-panel]")).not.toBeNull());
    expect(rows().length).toBe(3);
    expect(paneOne()).toBe(before);
  });
});
