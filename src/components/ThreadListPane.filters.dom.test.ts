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
    thread("a-run2", "Drafting the deck", { updatedAt: NOW - 700_000, busy: true }),
    thread("a-ask", "Pick a vendor", { updatedAt: NOW - 1_200_000, activity: "waiting-on-you" }),
    thread("a-gone", "Archived one", { updatedAt: NOW - 100, archivedAt: NOW - 50 }),
    thread("a-routine", "Routine run", { updatedAt: NOW - 100, routineRunId: "run-1" }),
    thread("a-burst", "Burst thread", { updatedAt: NOW - 100, busy: true, openedBy: { burstId: "b-1" } } as Partial<Task>),
  ],
} as unknown as Bot;
const launch = {
  id: "room-1", threadId: "r-main", name: "Launch", memberIds: ["atlas"], section: "Sales", unread: false, createdAt: 1, messages: [], members: [],
  tasks: [
    thread("r-main", "Kickoff", { updatedAt: NOW - 60_000 }),
    thread("r-plan", "Plan", { updatedAt: NOW - 7_200_000, activity: "waiting-on-you" }),
    thread("r-build", "Build", { updatedAt: NOW - 3_600_000, busy: true }),
  ],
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
  flushSync(() => root.render(createElement(BotEditorStore, { value, children: createElement("div", null, createElement(Sidebar, { open: true, onClose: () => {} }), createElement(ThreadListPane, { owner, key: owner.id })) })));
  await settle();
}
const rows = () => [...document.querySelectorAll<HTMLElement>("[data-panel-thread]")];
const chip = (name: string) => document.querySelector<HTMLButtonElement>(`[data-panel-filter="${name}"]`)!;
const search = () => document.querySelector<HTMLInputElement>("[data-panel-search]")!;
const click = (element: Element | null) => flushSync(() => (element as HTMLElement).click());
const type = (value: string) => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(search(), value);
  flushSync(() => search().dispatchEvent(new Event("input", { bubbles: true })));
};
const badges = (ownerId: string) => Object.fromEntries([...document.querySelectorAll<HTMLElement>(`[data-panel-row-status="${ownerId}"] [data-panel-badge]`)]
  .map((badge) => [badge.dataset.panelBadge!, Number(badge.textContent)]));
const rowCounts = () => {
  const counts: Record<string, number> = {};
  for (const row of rows()) if (row.dataset.status !== "done") counts[row.dataset.status!] = (counts[row.dataset.status!] ?? 0) + 1;
  return counts;
};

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

describe("Panel thread list filters and search", () => {
  it("counts each chip and starts on All", async () => {
    await draw();
    expect(["all", "active", "waiting", "done"].map((name) => chip(name).textContent)).toEqual(["All5", "Active3", "Waiting on me1", "Done2"]);
    expect(chip("all").getAttribute("aria-pressed")).toBe("true");
    expect(chip("done").getAttribute("aria-pressed")).toBe("false");
    expect(rows()).toHaveLength(5);
  });

  it("filters the rows by each chip", async () => {
    await draw();
    click(chip("active"));
    expect(rows().map((row) => row.dataset.status).sort()).toEqual(["running", "running", "waiting"]);
    click(chip("waiting"));
    expect(rows().map((row) => row.dataset.panelThread)).toEqual(["a-ask"]);
    click(chip("done"));
    expect(rows().map((row) => row.dataset.panelThread)).toEqual(["a-main", "a-old"]);
    expect(rows().every((row) => row.dataset.status === "done")).toBe(true);
    expect(rows()).toHaveLength(2);
    expect(chip("done").getAttribute("aria-pressed")).toBe("true");
    click(chip("all"));
    expect(rows()).toHaveLength(5);
  });

  it("uses real buttons for the chips, so Tab, Enter and Space work", async () => {
    await draw();
    const group = document.querySelector('[role="group"]');
    expect(group?.getAttribute("aria-label")).toBe(t("panel.filters.aria"));
    for (const name of ["all", "active", "waiting", "done"]) {
      expect(chip(name).tagName).toBe("BUTTON");
      expect(chip(name).getAttribute("type")).toBe("button");
      expect(chip(name).getAttribute("tabindex")).toBeNull();
      expect(group!.contains(chip(name))).toBe(true);
    }
  });

  it("searches the shown titles without regard to case, together with a chip", async () => {
    await draw();
    type("DRAFTING");
    expect(rows().map((row) => row.dataset.panelThread)).toEqual(["a-run", "a-run2"]);
    type("memo");
    expect(rows().map((row) => row.dataset.panelThread)).toEqual(["a-run"]);
    type("drafting");
    click(chip("waiting"));
    expect(rows()).toHaveLength(0);
    expect(search().getAttribute("aria-label")).toBe(t("panel.search"));
  });

  it("shows one line when nothing matches and keeps the new-thread button", async () => {
    await draw();
    type("zzz");
    expect(rows()).toHaveLength(0);
    expect(document.querySelector("[data-panel-empty]")?.textContent).toBe("No threads match");
    expect(document.querySelector("[data-panel-new-thread]")).not.toBeNull();
    type("");
    expect(document.querySelector("[data-panel-empty]")).toBeNull();
  });

  it("starts again on All with an empty search for another bot or room", async () => {
    await draw();
    click(chip("waiting"));
    type("pick");
    await draw("room-1");
    expect(chip("all").getAttribute("aria-pressed")).toBe("true");
    expect(search().value).toBe("");
    expect(rows()).toHaveLength(3);
  });
});

describe("Panel sidebar status badges", () => {
  it("shows the counts of the bot's threads that match pane 2", async () => {
    await draw();
    expect(badges("atlas")).toEqual({ waiting: 1, running: 2 });
    expect(rowCounts()).toEqual({ waiting: 1, running: 2 });
    const wait = document.querySelector('[data-panel-row-status="atlas"] [data-panel-badge="waiting"]')!;
    expect(wait.getAttribute("aria-label")).toBe("1 waiting on you");
    expect(document.querySelector('[data-panel-row-status="atlas"] [data-panel-badge="running"]')!.getAttribute("aria-label")).toBe("2 running");
    expect(document.querySelector('[data-panel-row-status="atlas"] [data-panel-badge="failed"]')).toBeNull();
  });

  it("shows the same for a room", async () => {
    await draw("room-1");
    expect(badges("room-1")).toEqual({ waiting: 1, running: 1 });
    expect(rowCounts()).toEqual({ waiting: 1, running: 1 });
  });

  it("keeps the badge a plain label that is not a button", async () => {
    await draw();
    const status = document.querySelector('[data-panel-row-status="atlas"]')!;
    expect(status.closest("button")).toBeNull();
    expect(status.querySelector("button")).toBeNull();
    expect(document.querySelector("[data-bot-mark-badge]")).toBeNull();
  });

  it("shows no status badges in Advanced", async () => {
    setInterfaceMode("advanced");
    await draw();
    expect(document.querySelector("[data-panel-row-status]")).toBeNull();
    expect(document.querySelector("[data-panel-badge]")).toBeNull();
  });
});
