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
const { Sidebar } = await import("./Sidebar");
const { panelActivity } = await import("@/lib/panel-threads");
const { ThreadListPane } = await import("./ThreadListPane");
const { BotEditorStore, initialState } = await import("@/state/store");
const { LAST_THREAD_KEY } = await import("@/lib/last-thread");
const { setLocale, t } = await import("@/lib/i18n");

const NOW = Date.now();
const thread = (threadId: string, title: string, extra: Partial<Task> = {}): Task =>
  ({ threadId, title, createdAt: NOW - 90_000_000, busy: false, modelSelection: { instanceId: "test", model: "m" }, approvalMode: "ask", ...extra } as Task);
const atlas = {
  id: "atlas", threadId: "a-main", name: "Atlas", title: "", description: "", color: "green", section: "Sales",
  notifications: true, unread: false, busy: false, messages: [], modelSelection: { instanceId: "test", model: "m" },
  tasks: [
    thread("a-old", "Quarterly numbers", { updatedAt: NOW - 3 * 3_600_000 }),
    thread("a-main", "New thread", { updatedAt: NOW - 120_000 }),
    thread("a-run", "Drafting the memo", { updatedAt: NOW - 600_000, busy: true }),
    thread("a-ask", "Pick a vendor", { updatedAt: NOW - 1_200_000, activity: "waiting-on-you" }),
    thread("a-gone", "Archived one", { updatedAt: NOW - 100, archivedAt: NOW - 50 }),
    thread("a-routine", "Routine run", { updatedAt: NOW - 100, routineRunId: "run-1" }),
  ],
} as unknown as Bot;
const launch = {
  id: "room-1", threadId: "r-main", name: "Launch", memberIds: ["atlas"], section: "Sales", unread: false, createdAt: 1, messages: [], members: [],
  tasks: [thread("r-main", "Kickoff", { updatedAt: NOW - 60_000 }), thread("r-plan", "Plan", { updatedAt: NOW - 7_200_000 })],
} as unknown as Group;
const state = (selectedId = "atlas"): AppState => ({
  ...initialState, connected: true, selectedId, activeView: "chat", bots: [atlas], groups: [launch], sections: ["Sales"],
  instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" } } as InstanceInfo],
});

let root: Root;
const dispatch = vi.fn();
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
async function draw(selectedId = "atlas") {
  const value = { state: state(selectedId), dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  const owner = selectedId === "atlas" ? atlas : launch;
  flushSync(() => root.render(createElement(BotEditorStore, { value, children: createElement("div", null, createElement(Sidebar, { open: true, onClose: () => {} }), createElement(ThreadListPane, { owner })) })));
  await settle();
}
const pane = () => document.querySelector<HTMLElement>('[data-panel-pane="threads"]');
const rows = () => [...document.querySelectorAll<HTMLElement>("[data-panel-thread]")];
const click = (element: Element | null) => flushSync(() => (element as HTMLElement).click());

beforeAll(() => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query.startsWith("(min-width"), media: query, addEventListener: () => {}, removeEventListener: () => {} }));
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
  setInterfaceMode("panel");
});

describe("Panel activity", () => {
  it("lists only waiting and failed threads across visible owners, newest first", () => {
    const room = { ...launch, messages: [{ kind: "activity", tool: { ok: false } }] } as unknown as Group;
    const hidden = { ...atlas, id: "hidden", hidden: true };
    const { activity } = panelActivity([atlas, hidden], [room], []);
    expect(activity).toMatchObject([
      { botId: "room-1", ownerName: "Launch", threadId: "r-main", status: "failed" },
      { botId: "atlas", ownerName: "Atlas", threadId: "a-ask", status: "waiting" },
    ]);
  });

  it("keeps read threads in opening order and skips missing or unlisted targets", () => {
    const { recent } = panelActivity([atlas], [launch], [
      { botId: "room-1", threadId: "r-plan" },
      { botId: "atlas", threadId: "a-gone" },
      { botId: "atlas", threadId: "a-routine" },
      { botId: "room-1", threadId: "a-main" },
      { botId: "atlas", threadId: "a-main" },
    ]);
    expect(recent.map((row) => row.threadId)).toEqual(["r-plan", "a-main"]);
  });
});

describe("Panel mode panes", () => {
  it("lists the threads of the chosen bot by section, newest first in each, with a title, a status and a time", async () => {
    await draw();
    expect(pane()).not.toBeNull();
    expect(rows().map((row) => row.dataset.panelThread)).toEqual(["a-ask", "a-run", "a-main", "a-old"]);
    expect(rows().map((row) => row.dataset.status)).toEqual(["waiting", "running", "idle", "idle"]);
    expect(rows()[0]!.textContent).toContain("Waiting on you");
    expect(rows()[1]!.textContent).toContain("Running");
    expect(rows()[2]!.textContent).toContain("New thread");
    expect(rows()[3]!.textContent).toMatch(/3\s*h|hour/i);
    expect(rows()[2]!.getAttribute("aria-current")).toBe("true");
  });

  it("names the pane once, so a screen reader does not read the name twice", async () => {
    await draw();
    const name = t("panel.threads.aria", { name: "Atlas" });
    expect(pane()!.getAttribute("aria-label")).toBe(name);
    expect([...pane()!.querySelectorAll("[aria-label]")].map((node) => node.getAttribute("aria-label"))).not.toContain(name);
  });

  it("lists a room's threads the same way", async () => {
    await draw("room-1");
    expect(rows().map((row) => row.dataset.panelThread)).toEqual(["r-main", "r-plan"]);
  });

  it("opens a thread through the thread helper and starts a new one", async () => {
    await draw();
    click(rows()[3]!);
    expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "atlas", threadId: "a-old" });
    dispatch.mockClear();
    click(document.querySelector("[data-panel-new-thread]"));
    expect(dispatch).toHaveBeenCalledWith({ type: "newTask", botId: "atlas" });
  });

  it("keeps thread rows out of the sidebar and lists departments with their rooms and bots", async () => {
    await draw();
    const sidebar = document.querySelector("nav, aside, [data-sidebar]")?.closest("div") ?? document.body;
    expect(sidebar.querySelector("[data-sidebar-thread-row]")).toBeNull();
    expect(sidebar.querySelector("[data-sidebar-activity-row]")).toBeNull();
    expect(document.querySelector(`button[aria-label="${t("task.expandNamed", { name: "Atlas" })}"], button[aria-label="${t("task.collapseNamed", { name: "Atlas" })}"]`)).toBeNull();
    const section = document.querySelector('[data-sidebar-section-id]:has([data-sidebar-bot-row="atlas"])');
    expect(section, "Atlas sits under its department").not.toBeNull();
    expect(section!.querySelector('[data-sidebar-group-row="room-1"]')).not.toBeNull();
  });

  it("opens the remembered thread when a bot is clicked", async () => {
    stored.set(LAST_THREAD_KEY, JSON.stringify({ atlas: "a-old" }));
    await draw();
    click(document.querySelector('[data-sidebar-bot-row="atlas"]'));
    expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "atlas", threadId: "a-old" });
  });

  it("opens the remembered thread when a room is clicked, and the room's own when there is none", async () => {
    stored.set(LAST_THREAD_KEY, JSON.stringify({ "room-1": "r-plan" }));
    await draw();
    click(document.querySelector('[data-sidebar-group-row="room-1"]'));
    expect(dispatch).toHaveBeenCalledWith({ type: "select", id: "room-1", thread: "r-plan" });
    expect(dispatch).toHaveBeenCalledWith({ type: "switchGroupTask", groupId: "room-1", threadId: "r-plan" });
    dispatch.mockClear();
    stored.set(LAST_THREAD_KEY, JSON.stringify({ "room-1": "r-gone" }));
    click(document.querySelector('[data-sidebar-group-row="room-1"]'));
    expect(dispatch).toHaveBeenCalledWith({ type: "select", id: "room-1" });
    expect(dispatch).not.toHaveBeenCalledWith(expect.objectContaining({ type: "switchGroupTask" }));
  });

  it("leaves Advanced and Simple as they were: threads in the sidebar", async () => {
    setInterfaceMode("advanced");
    await draw();
    click(document.querySelector(`button[aria-label="${t("task.expandNamed", { name: "Atlas" })}"]`));
    await settle();
    expect(document.querySelector("[data-sidebar-thread-row]")).not.toBeNull();
  });
});
