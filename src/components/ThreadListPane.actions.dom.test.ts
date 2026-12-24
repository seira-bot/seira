// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, Group, InstanceInfo, Task } from "@/state/store";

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
const { ThreadListPane } = await import("./ThreadListPane");
const { BotEditorStore, initialState } = await import("@/state/store");
const { clearToast, getPowerToast } = await import("@/lib/power");
const { sortPanelRows } = await import("@/lib/panel-thread-actions");
const { setLocale, t } = await import("@/lib/i18n");

const NOW = Date.now();
const thread = (threadId: string, title: string, extra: Partial<Task> = {}): Task =>
  ({ threadId, title, createdAt: NOW - 90_000_000, busy: false, modelSelection: { instanceId: "test", model: "m" }, approvalMode: "ask", ...extra } as Task);

const nova = {
  id: "nova", threadId: "n-open", name: "Nova", title: "", description: "", color: "green", section: "Sales",
  notifications: true, unread: false, busy: false, messages: [], modelSelection: { instanceId: "test", model: "m" },
  projects: [{ id: "f-1", name: "Clients", emoji: "📁" }],
  tasks: [
    thread("n-open", "Weekly notes", { updatedAt: NOW - 60_000 }),
    thread("n-beta", "beta plan", { updatedAt: NOW - 120_000, unread: true }),
    thread("n-alpha", "Alpha report", { updatedAt: NOW - 180_000 }),
    thread("n-run", "Drafting", { updatedAt: NOW - 240_000, busy: true }),
    thread("n-arch", "Archived one", { updatedAt: NOW - 300_000, archivedAt: NOW - 200_000 }),
    thread("n-snooze", "Later please", { updatedAt: NOW - 360_000, snoozedUntil: NOW + 86_400_000 }),
  ],
} as unknown as Bot;

const launch = {
  id: "room-1", threadId: "r-main", name: "Launch", memberIds: ["nova"], section: "Sales", unread: false, createdAt: 1, messages: [], members: [],
  tasks: [
    thread("r-main", "Kickoff", { updatedAt: NOW - 60_000 }),
    thread("r-plan", "Plan", { updatedAt: NOW - 120_000, unread: true }),
    thread("r-old", "Old talk", { updatedAt: NOW - 180_000 }),
  ],
} as unknown as Group;

const state = (selectedId: string): AppState => ({
  ...initialState, connected: true, selectedId, activeView: "chat", bots: [nova], groups: [launch], sections: ["Sales"],
  instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" } } as InstanceInfo],
});

let root: Root;
const dispatch = vi.fn();
const requests: { url: string; body?: string }[] = [];
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
async function draw(owner: Bot | Group = nova) {
  const value = { state: state(owner.id), dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  flushSync(() => root.render(createElement(BotEditorStore, { value, children: createElement(ThreadListPane, { owner, key: owner.id }) })));
  for (let i = 0; i < 3; i++) await settle();
}
const row = (threadId: string) => document.querySelector<HTMLElement>(`[data-panel-thread="${threadId}"]`)!;
const rowsIn = (section: string) => [...document.querySelectorAll<HTMLElement>(`[data-panel-section="${section}"] [data-panel-thread]`)].map((el) => el.dataset.panelThread);
const click = (element: Element | null | undefined) => flushSync(() => (element as HTMLElement).click());
const key = (element: Element, init: KeyboardEventInit) => flushSync(() => element.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })));
const rowAction = (threadId: string, name: "pin" | "archive" | "menu") => row(threadId).parentElement!.querySelector(`[data-panel-row-${name}]`);
const openMenu = (threadId: string) => { click(rowAction(threadId, "menu")); return document.querySelector<HTMLElement>(`[data-panel-thread-menu="${threadId}"]`)!; };
const menuItem = (name: string) => document.querySelector<HTMLElement>(`[data-panel-thread-menu] [data-panel-action="${name}"]`);
const sent = (type: string) => dispatch.mock.calls.map(([action]) => action).filter((action) => action.type === type);
const unfold = (section: string) => click(document.querySelector(`[data-panel-section="${section}"] button[aria-expanded="false"]`));

beforeAll(() => {
  vi.stubGlobal("fetch", (url: string, init?: RequestInit) => {
    requests.push({ url: String(url), body: typeof init?.body === "string" ? init.body : undefined });
    return new Promise(() => {});
  });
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
  requests.length = 0;
  clearToast();
  setInterfaceMode("panel");
});

describe("Panel pane 2 thread actions, for a bot", () => {
  it("sorts inside each section: recent activity, unread first, title A–Z", async () => {
    await draw();
    expect(rowsIn("recent")).toEqual(["n-open", "n-beta", "n-alpha"]);
    click(document.querySelector("[data-panel-sort]")!.closest("button"));
    click([...document.querySelectorAll<HTMLElement>('[role="menuitemradio"]')].find((item) => item.textContent?.includes(t("panel.sort.title"))));
    expect(rowsIn("recent")).toEqual(["n-alpha", "n-beta", "n-open"]);
    const rows = [{ title: "b", unread: false, at: 3 }, { title: "a", unread: true, at: 1 }, { title: "c", unread: false, at: 2 }];
    expect(sortPanelRows(rows, "unread").map((one) => one.title)).toEqual(["a", "b", "c"]);
  });

  it("offers every action in the row menu, and the menu opens from the •••, a right-click and Shift+F10", async () => {
    await draw();
    const menu = openMenu("n-beta");
    expect(menu.getAttribute("role")).toBe("menu");
    expect([...menu.querySelectorAll<HTMLElement>("[data-panel-action]")].map((item) => item.dataset.panelAction)).toEqual(["rename", "pin", "read", "track", "snooze", "archive", "delete"]);
    expect(menu.querySelectorAll('[role="menuitemradio"][data-panel-folder]')).toHaveLength(2);
    expect(document.activeElement).toBe(menu.querySelector("[data-panel-action=rename]"));
    key(menu, { key: "Escape" });
    expect(document.querySelector("[data-panel-thread-menu]")).toBeNull();
    flushSync(() => row("n-alpha").dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true, clientX: 20, clientY: 30 })));
    expect(document.querySelector('[data-panel-thread-menu="n-alpha"]')).not.toBeNull();
    key(document.querySelector("[data-panel-thread-menu]")!, { key: "Escape" });
    key(row("n-open"), { key: "F10", shiftKey: true });
    expect(document.querySelector('[data-panel-thread-menu="n-open"]')).not.toBeNull();
  });

  it("tracks a thread as work from its row menu, and offers Don't track for one that is tracked", async () => {
    await draw();
    openMenu("n-beta");
    expect(menuItem("track")?.textContent).toBe("Track this");
    click(menuItem("track"));
    expect(requests.map((request) => request.url)).toContain("/api/threads/n-beta/track");
    await draw({ ...nova, tasks: nova.tasks!.map((task) => ({ ...task, tracked: true as const })) });
    openMenu("n-beta");
    expect(menuItem("track")?.textContent).toBe("Don't track");
    click(menuItem("track"));
    expect(requests.map((request) => request.url)).toContain("/api/threads/n-beta/untrack");
  });

  it("renames in a dialog: a blank name keeps it open with an error, Enter saves", async () => {
    await draw();
    key(row("n-alpha"), { key: "F2" });
    const dialog = document.querySelector<HTMLFormElement>("[data-panel-rename-dialog]")!;
    const input = dialog.querySelector("input")!;
    expect(document.activeElement).toBe(input);
    const setValue = (value: string) => flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    setValue("   ");
    flushSync(() => dialog.requestSubmit());
    expect(input.getAttribute("aria-invalid")).toBe("true");
    expect(document.getElementById(input.getAttribute("aria-describedby")!)?.textContent).toBe(t("panel.rename.empty"));
    expect(sent("renameTask")).toEqual([]);
    setValue("Alpha summary");
    flushSync(() => dialog.requestSubmit());
    expect(sent("renameTask")).toEqual([{ type: "renameTask", botId: "nova", threadId: "n-alpha", title: "Alpha summary" }]);
    expect(document.querySelector("[data-panel-rename-dialog]")).toBeNull();
  });

  it("pins and unpins from the row's pin button", async () => {
    await draw();
    click(rowAction("n-alpha", "pin"));
    expect(sent("updateTask")).toEqual([{ type: "updateTask", botId: "nova", threadId: "n-alpha", patch: { pinned: true } }]);
  });

  it("marks an unread thread read", async () => {
    await draw();
    openMenu("n-beta");
    click(menuItem("read"));
    expect(requests).toContainEqual({ url: "/api/bots/nova/read", body: JSON.stringify({ threadId: "n-beta" }) });
    openMenu("n-alpha");
    expect(menuItem("read")).toBeNull();
  });

  it("snoozes until tomorrow, and Ctrl+Z undoes it", async () => {
    await draw();
    openMenu("n-alpha");
    click(menuItem("snooze"));
    const [snoozed] = sent("updateTask");
    expect(snoozed.patch.snoozedUntil).toBeGreaterThan(NOW);
    expect(getPowerToast()?.text).toBe(t("panel.undo.snoozed", { title: "Alpha report" }));
    key(document.body, { key: "z", ctrlKey: true });
    expect(sent("updateTask")[1]).toEqual({ type: "updateTask", botId: "nova", threadId: "n-alpha", patch: { snoozedUntil: null } });
    expect(getPowerToast()?.text).toBe(t("panel.undo.done"));
  });

  it("archives from the row's button with an Undo bar, and archiving the open thread opens its neighbour", async () => {
    await draw();
    click(rowAction("n-open", "archive"));
    expect(sent("updateTask")).toEqual([expect.objectContaining({ threadId: "n-open", patch: { archivedAt: expect.any(Number) } })]);
    expect(sent("switchTask")).toEqual([expect.objectContaining({ botId: "nova", threadId: "n-beta" })]);
    const toast = getPowerToast()!;
    expect(toast.text).toBe(t("panel.undo.archived", { title: "Weekly notes" }));
    flushSync(() => toast.actions[0]!.run());
    expect(sent("updateTask")[1]).toEqual({ type: "updateTask", botId: "nova", threadId: "n-open", patch: { archivedAt: null } });
    key(document.body, { key: "z", metaKey: true });
    expect(sent("updateTask")).toHaveLength(2);
  });

  it("leaves Ctrl+Z to a text box", async () => {
    await draw();
    click(rowAction("n-alpha", "archive"));
    key(document.querySelector("[data-panel-search]")!, { key: "z", ctrlKey: true });
    expect(sent("updateTask")).toHaveLength(1);
  });

  it("moves a thread to a folder", async () => {
    await draw();
    openMenu("n-alpha");
    click(document.querySelector('[data-panel-folder="f-1"]'));
    expect(sent("updateTask")).toEqual([{ type: "updateTask", botId: "nova", threadId: "n-alpha", patch: { projectId: "f-1" } }]);
  });

  it("always asks before Delete, offers Archive instead, and keeps running threads", async () => {
    await draw();
    key(row("n-alpha"), { key: "Delete" });
    let dialog = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    expect(dialog).not.toBeNull();
    expect(sent("deleteTask")).toEqual([]);
    click(dialog.querySelector("[data-confirm-alternative]"));
    expect(sent("updateTask")).toEqual([expect.objectContaining({ threadId: "n-alpha", patch: { archivedAt: expect.any(Number) } })]);
    expect(sent("deleteTask")).toEqual([]);
    openMenu("n-beta");
    click(menuItem("delete"));
    dialog = document.querySelector<HTMLElement>('[role="alertdialog"]')!;
    click([...dialog.querySelectorAll("button")].find((button) => button.textContent === t("panel.action.delete")));
    expect(sent("deleteTask")).toEqual([{ type: "deleteTask", botId: "nova", threadId: "n-beta" }]);
    key(row("n-run"), { key: "Delete" });
    expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  });

  it("marks a read bot thread unread from the row menu", async () => {
    await draw();
    const menu = openMenu("n-open");
    expect([...menu.querySelectorAll<HTMLElement>("[data-panel-action]")].map((item) => item.dataset.panelAction)).toEqual(["rename", "pin", "unread", "track", "snooze", "archive", "delete"]);
    click(menuItem("unread"));
    expect(requests).toContainEqual({ url: "/api/bots/nova/read", body: JSON.stringify({ threadId: "n-open", unread: true }) });
  });

  it("unarchives and stops snoozing from the Archived and Snoozed lists", async () => {
    await draw();
    unfold("archived");
    unfold("snoozed");
    openMenu("n-arch");
    click(menuItem("unarchive"));
    openMenu("n-snooze");
    click(menuItem("unsnooze"));
    expect(sent("updateTask")).toEqual([
      { type: "updateTask", botId: "nova", threadId: "n-arch", patch: { archivedAt: null } },
      { type: "updateTask", botId: "nova", threadId: "n-snooze", patch: { snoozedUntil: null } },
    ]);
  });

  it("selects several: Mark read, Archive with Undo, Delete asks first, Esc leaves", async () => {
    await draw();
    click(document.querySelector("[data-panel-select]"));
    expect(row("n-alpha").getAttribute("role")).toBe("option");
    expect(row("n-alpha").closest('[role="listbox"]')!.getAttribute("aria-multiselectable")).toBe("true");
    click(row("n-alpha"));
    click(row("n-beta"));
    click(row("n-run"));
    expect(row("n-alpha").getAttribute("aria-selected")).toBe("true");
    expect(row("n-run").getAttribute("aria-selected")).toBe("false");
    expect(row("n-run").getAttribute("aria-disabled")).toBe("true");
    expect(document.querySelector("[data-panel-select-bar]")?.textContent).toContain(t("task.bulk.selected", { count: 2 }));
    click(document.querySelector('[data-panel-bulk="read"]'));
    expect(requests.filter((request) => request.url === "/api/bots/nova/read").map((request) => request.body)).toEqual([JSON.stringify({ threadId: "n-beta" })]);
    click(document.querySelector('[data-panel-bulk="archive"]'));
    expect(sent("updateTask").map((action) => action.threadId)).toEqual(["n-beta", "n-alpha"]);
    expect(getPowerToast()?.text).toBe(t("panel.undo.archivedMany", { count: 2 }));
    key(document.body, { key: "z", ctrlKey: true });
    expect(sent("updateTask").slice(2)).toEqual([
      { type: "updateTask", botId: "nova", threadId: "n-beta", patch: { archivedAt: null } },
      { type: "updateTask", botId: "nova", threadId: "n-alpha", patch: { archivedAt: null } },
    ]);
    key(document.body, { key: "Escape" });
    expect(document.querySelector("[data-panel-select-bar]")).toBeNull();
    expect(row("n-alpha").getAttribute("aria-selected")).toBe("false");
    expect(row("n-alpha").closest('[role="listbox"]')!.hasAttribute("aria-multiselectable")).toBe(false);
  });

  it("deletes several only after the bulk confirm", async () => {
    await draw();
    click(document.querySelector("[data-panel-select]"));
    click(row("n-alpha"));
    click(row("n-beta"));
    click([...document.querySelectorAll<HTMLElement>("[data-panel-select-bar] button")].find((button) => button.textContent === t("task.bulk.delete", { count: 2 })));
    expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
    expect(requests.some((request) => request.url.endsWith("/tasks/delete"))).toBe(false);
    click([...document.querySelectorAll<HTMLElement>('[role="alertdialog"] button')].find((button) => button.textContent === t("task.bulk.delete", { count: 2 })));
    expect(requests).toContainEqual({ url: "/api/bots/nova/tasks/delete", body: JSON.stringify({ threadIds: ["n-beta", "n-alpha"] }) });
  });
});

describe("Panel pane 2 thread actions, for a room", () => {
  it("renames, pins, marks read, snoozes and deletes through the room's own actions", async () => {
    await draw(launch);
    const menu = openMenu("r-plan");
    expect([...menu.querySelectorAll<HTMLElement>("[data-panel-action]")].map((item) => item.dataset.panelAction)).toEqual(["rename", "pin", "read", "track", "snooze", "archive", "delete"]);
    click(menuItem("read"));
    expect(requests).toContainEqual({ url: "/api/groups/room-1/read", body: JSON.stringify({ threadId: "r-plan" }) });
    const oldMenu = openMenu("r-old");
    expect([...oldMenu.querySelectorAll<HTMLElement>("[data-panel-action]")].map((item) => item.dataset.panelAction)).toEqual(["rename", "pin", "unread", "track", "snooze", "archive", "delete"]);
    click(menuItem("unread"));
    expect(requests).toContainEqual({ url: "/api/groups/room-1/read", body: JSON.stringify({ threadId: "r-old", unread: true }) });
    openMenu("r-old");
    click(menuItem("snooze"));
    expect(sent("snoozeGroupTask")).toEqual([{ type: "snoozeGroupTask", groupId: "room-1", threadId: "r-old", snoozedUntil: expect.any(Number) }]);
    key(document.body, { key: "z", ctrlKey: true });
    expect(sent("snoozeGroupTask")[1]).toEqual({ type: "snoozeGroupTask", groupId: "room-1", threadId: "r-old", snoozedUntil: null });
    click(rowAction("r-plan", "pin"));
    expect(sent("pinGroupTask")).toEqual([{ type: "pinGroupTask", groupId: "room-1", threadId: "r-plan", pinned: true, title: "Plan" }]);
    key(row("r-old"), { key: "F2" });
    const dialog = document.querySelector<HTMLFormElement>("[data-panel-rename-dialog]")!;
    const input = dialog.querySelector("input")!;
    flushSync(() => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "Older talk");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    flushSync(() => dialog.requestSubmit());
    expect(sent("renameGroupTask")).toEqual([{ type: "renameGroupTask", groupId: "room-1", threadId: "r-old", title: "Older talk" }]);
    key(row("r-old"), { key: "Delete" });
    click([...document.querySelectorAll<HTMLElement>('[role="alertdialog"] button')].find((button) => button.textContent === t("panel.action.delete")));
    expect(sent("deleteGroupTask")).toEqual([{ type: "deleteGroupTask", groupId: "room-1", threadId: "r-old" }]);
  });

  it("archives with Undo and Ctrl+Z", async () => {
    await draw(launch);
    click(rowAction("r-old", "archive"));
    expect(sent("archiveGroupTask")).toEqual([{ type: "archiveGroupTask", groupId: "room-1", threadId: "r-old", archivedAt: expect.any(Number) }]);
    key(document.body, { key: "z", ctrlKey: true });
    expect(sent("archiveGroupTask")[1]).toEqual({ type: "archiveGroupTask", groupId: "room-1", threadId: "r-old", archivedAt: null });
  });

  it("selects several and deletes them through the room's bulk delete, keeping one thread", async () => {
    await draw(launch);
    click(document.querySelector("[data-panel-select]"));
    click(row("r-plan"));
    click(row("r-old"));
    click([...document.querySelectorAll<HTMLElement>("[data-panel-select-bar] button")].find((button) => button.textContent === t("task.bulk.delete", { count: 2 })));
    click([...document.querySelectorAll<HTMLElement>('[role="alertdialog"] button')].find((button) => button.textContent === t("task.bulk.delete", { count: 2 })));
    expect(requests).toContainEqual({ url: "/api/groups/room-1/tasks/delete", body: JSON.stringify({ threadIds: ["r-plan", "r-old"] }) });
  });
});
