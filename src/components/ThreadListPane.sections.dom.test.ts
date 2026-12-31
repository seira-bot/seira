// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AppState, Bot, Group, InstanceInfo, Message, Task } from "@/state/store";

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
const { forgetRecentMessages } = await import("@/lib/thread-recent-messages");
const { setLocale, t } = await import("@/lib/i18n");

const NOW = Date.now();
const thread = (threadId: string, title: string, extra: Partial<Task> = {}): Task =>
  ({ threadId, title, createdAt: NOW - 90_000_000, busy: false, modelSelection: { instanceId: "test", model: "m" }, approvalMode: "ask", ...extra } as Task);
const said = (id: string, role: "user" | "assistant", text: string) => ({ id, role, kind: "text", text, createdAt: NOW - 1_000 }) as unknown as Message;
const failedStep = (id: string) => ({ id, role: "assistant", kind: "activity", text: "", tool: { name: "Bash", ok: false, input: {} }, createdAt: NOW - 500 }) as unknown as Message;

const nova = {
  id: "nova", threadId: "n-idle", name: "Nova", title: "", description: "", color: "green", section: "Sales",
  notifications: true, unread: false, busy: false, messages: [said("m-open", "assistant", "All set for today")], modelSelection: { instanceId: "test", model: "m" },
  tasks: [
    thread("n-idle", "Weekly notes", { updatedAt: NOW - 60_000 }),
    thread("n-run", "Drafting the memo", { updatedAt: NOW - 120_000, busy: true }),
    thread("n-wait", "Pick a vendor", { updatedAt: NOW - 180_000, activity: "waiting-on-you", unread: true }),
    thread("n-queue", "Next in line", { updatedAt: NOW - 240_000 }),
    thread("n-fail", "Deploy the site", { updatedAt: NOW - 300_000 }),
    thread("n-closed", "Old helper job", { updatedAt: NOW - 360_000, closedBy: { botId: "nova", name: "Nova", at: NOW - 360_000 } }),
    thread("n-pin", "Pinned plan", { updatedAt: NOW - 420_000, pinned: true, activity: "waiting-on-you" }),
    thread("n-pinrun", "Pinned and running", { updatedAt: NOW - 430_000, pinned: true, busy: true }),
    thread("n-answer", "Compare two hosts", { updatedAt: NOW - 440_000, unread: true }),
    thread("n-asked", "Marked unread by hand", { updatedAt: NOW - 450_000, unread: true }),
    thread("n-arch", "Archived one", { updatedAt: NOW - 480_000, archivedAt: NOW - 400_000 }),
    thread("n-snooze", "Later please", { updatedAt: NOW - 540_000, snoozedUntil: 0 }),
    thread("n-routine", "Routine run", { updatedAt: NOW - 100, routineRunId: "run-1" }),
  ],
} as unknown as Bot;
const LISTED = ["n-idle", "n-run", "n-wait", "n-queue", "n-fail", "n-closed", "n-pin", "n-pinrun", "n-answer", "n-asked", "n-arch", "n-snooze"];

const launch = {
  id: "room-1", threadId: "r-main", name: "Launch", memberIds: ["nova"], section: "Sales", unread: false, createdAt: 1, messages: [], members: [],
  queue: [{ botId: "nova", threadId: "r-queue", state: "queued", position: 1, of: 1 }],
  tasks: [
    thread("r-main", "Kickoff", { updatedAt: NOW - 60_000 }),
    thread("r-queue", "Waits its turn", { updatedAt: NOW - 120_000 }),
    thread("r-build", "Build", { updatedAt: NOW - 180_000, busy: true }),
  ],
} as unknown as Group;

const PAGES: Record<string, Message[]> = {
  "n-run": [said("r1", "user", "Write the memo")],
  "n-wait": [said("w1", "assistant", "Which vendor should I pick?")],
  "n-fail": [said("f1", "user", "Deploy it"), failedStep("f2")],
  "n-answer": [said("a1", "user", "Which one?"), said("a2", "assistant", "The second one")],
  "n-asked": [said("q1", "user", "Remind me later")],
  "n-closed": [said("c1", "assistant", "Handed it back")],
};

const state = (selectedId: string): AppState => ({
  ...initialState, connected: true, selectedId, activeView: "chat", bots: [nova], groups: [launch], sections: ["Sales"],
  pendingQueued: { "n-queue": [{ queueId: "q1", text: "and then this" }] },
  instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test", snapshot: { state: "available" } } as InstanceInfo],
});

let root: Root;
const dispatch = vi.fn();
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
async function draw(selectedId = "nova") {
  const value = { state: state(selectedId), dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  const owner = selectedId === "nova" ? nova : launch;
  const render = () => flushSync(() => root.render(createElement(BotEditorStore, { value, children: createElement("div", null, createElement(Sidebar, { open: true, onClose: () => {} }), createElement(ThreadListPane, { owner, key: owner.id })) })));
  render();
  for (let i = 0; i < 5; i++) await settle();
  render();
}
const row = (threadId: string) => document.querySelector<HTMLElement>(`[data-panel-thread="${threadId}"]`)!;
const rowsIn = (section: string) => [...document.querySelectorAll<HTMLElement>(`[data-panel-section="${section}"] [data-panel-thread]`)].map((el) => el.dataset.panelThread);
const unfold = (section: string) => flushSync(() => document.querySelector<HTMLElement>(`[data-panel-section="${section}"] button[aria-expanded="false"]`)!.click());

beforeAll(() => {
  vi.stubGlobal("fetch", async (url: string) => {
    const threadId = decodeURIComponent(String(url).match(/\/api\/threads\/([^/]+)\/messages/)?.[1] ?? "");
    return new Response(JSON.stringify({ messages: PAGES[threadId] ?? [] }), { status: 200, headers: { "content-type": "application/json" } });
  });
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
  flushSync(() => root.render(null));
  dispatch.mockClear();
  forgetRecentMessages();
  setInterfaceMode("panel");
});

describe("Panel pane 2 status", () => {
  it("shows the app's own state on every thread, not only the open one", async () => {
    await draw();
    expect(row("n-run").dataset.status).toBe("running");
    expect(row("n-wait").dataset.status).toBe("waiting");
    expect(row("n-queue").dataset.status).toBe("queued");
    expect(row("n-idle").dataset.status).toBe("idle");
    expect(row("n-closed").dataset.status).toBe("closed");
    expect(row("n-fail").dataset.status).toBe("failed");
    expect(row("n-fail").textContent).toContain(t("panel.status.failed"));
    expect(row("n-queue").textContent).toContain(t("panel.status.queued"));
    expect(row("n-closed").textContent).toContain(t("panel.status.closed"));
  });

  it("gives idle no badge, but still names it for screen readers", async () => {
    await draw();
    const status = row("n-idle").querySelector<HTMLElement>("[data-panel-status]")!;
    expect(status.className).toContain("sr-only");
    expect(status.textContent).toBe(t("panel.status.idle"));
    expect(status.querySelector("svg")).toBeNull();
    expect(row("n-run").querySelector("[data-panel-status] svg")).not.toBeNull();
  });

  it("shows each thread's preview as speaker and text, and bold titles for unread", async () => {
    await draw();
    expect(row("n-idle").querySelector("[data-panel-preview]")?.textContent).toBe("Nova: All set for today");
    expect(document.getElementById(row("n-idle").getAttribute("aria-describedby")!)?.textContent).toBe("Nova: All set for today");
    expect(row("n-wait").querySelector("[data-panel-preview]")?.textContent).toBe("Nova: Which vendor should I pick?");
    expect(row("n-run").querySelector("[data-panel-preview]")?.textContent).toBe(t("sidebar.preview.you", { text: "Write the memo" }));
    expect(row("n-wait").hasAttribute("data-unread")).toBe(true);
    expect(row("n-wait").querySelector(".font-semibold")?.textContent).toBe("Pick a vendor");
    expect(row("n-idle").hasAttribute("data-unread")).toBe(false);
    expect(row("n-idle").querySelector(".font-semibold")).toBeNull();
  });

  it("marks a running row in every section, Pinned included, with a bar, an icon and a word", async () => {
    await draw();
    expect(rowsIn("pinned")).toContain("n-pinrun");
    for (const id of ["n-run", "n-pinrun"]) {
      expect(row(id).className, id).toContain("before:bg-success");
      const status = row(id).querySelector<HTMLElement>("[data-panel-status]")!;
      expect(status.textContent, id).toBe(t("panel.status.running"));
      const icon = status.querySelector("svg")!.getAttribute("class");
      expect(icon, id).toContain("animate-spin");
      expect(icon, id).toContain("motion-reduce:animate-none");
    }
    for (const id of ["n-pin", "n-wait", "n-queue", "n-idle", "n-fail"]) {
      expect(row(id).className, id).not.toContain("before:bg-success");
      expect(row(id).querySelector(".animate-spin"), id).toBeNull();
    }
  });

  it("marks a finished thread only while its answer is unread", async () => {
    await draw();
    expect(row("n-answer").querySelector("[data-panel-unread-answer]")?.textContent).toBe(t("panel.row.unreadAnswer"));
    expect(row("n-answer").getAttribute("aria-label")).toContain(t("panel.row.unreadAnswer"));
    for (const id of ["n-idle", "n-wait", "n-run", "n-asked"]) expect(row(id).querySelector("[data-panel-unread-answer]"), id).toBeNull();
    expect(row("n-asked").getAttribute("aria-label")).toContain(t("panel.row.unread"));
  });

  it("never says Done or Active on a row", async () => {
    await draw();
    unfold("archived");
    unfold("snoozed");
    for (const el of document.querySelectorAll<HTMLElement>("[data-panel-thread]")) {
      expect(el.textContent).not.toMatch(/\b(Done|Active)\b/);
    }
  });

  it("works out a room thread's state the same way", async () => {
    await draw("room-1");
    expect(row("r-main").dataset.status).toBe("idle");
    expect(row("r-queue").dataset.status).toBe("queued");
    expect(row("r-build").dataset.status).toBe("running");
    expect(rowsIn("inProgress")).toEqual(["r-queue", "r-build"]);
  });

  it("feeds pane 1's waiting pill from the same predicate", async () => {
    await draw();
    const pill = document.querySelector<HTMLElement>('[data-panel-row-button="nova"] [data-panel-waiting-pill]');
    const shown = (status: string) => [...document.querySelectorAll<HTMLElement>(`[data-panel-thread][data-status="${status}"]`)].length;
    expect(Number(pill?.textContent)).toBe(shown("waiting"));
    expect(Number(pill?.textContent)).toBe(2);
  });
});

describe("Panel pane 2 sections", () => {
  it("puts every listed thread in exactly one of the sections, and together they hold them all", async () => {
    await draw();
    unfold("archived");
    unfold("snoozed");
    const sections = ["pinned", "needsYou", "inProgress", "recent", "archived", "snoozed"];
    const placed = sections.flatMap((section) => rowsIn(section));
    expect(placed.length).toBe(new Set(placed).size);
    expect([...placed].sort()).toEqual([...LISTED].sort());
    expect(document.querySelectorAll("[data-panel-thread]")).toHaveLength(LISTED.length);
  });

  it("orders the sections Pinned, Needs you, In progress, Recent, with Archived and Snoozed folded below", async () => {
    await draw();
    expect([...document.querySelectorAll<HTMLElement>("[data-panel-section]")].map((el) => el.dataset.panelSection))
      .toEqual(["pinned", "needsYou", "inProgress", "recent", "archived", "snoozed"]);
    expect(rowsIn("pinned")).toEqual(["n-pin", "n-pinrun"]);
    expect(rowsIn("needsYou")).toEqual(["n-wait", "n-fail"]);
    expect(rowsIn("inProgress")).toEqual(["n-run", "n-queue"]);
    expect(rowsIn("recent")).toEqual(["n-idle", "n-closed", "n-answer", "n-asked"]);
    expect(rowsIn("archived")).toEqual([]);
    const fold = document.querySelector<HTMLElement>('[data-panel-section="archived"] button')!;
    expect(fold.getAttribute("aria-expanded")).toBe("false");
    expect(fold.textContent).toBe(t("panel.section.archived", { count: 1 }));
    unfold("archived");
    expect(rowsIn("archived")).toEqual(["n-arch"]);
    const archived = document.querySelector('[data-panel-section="archived"] [role="listbox"]')!;
    expect(fold.getAttribute("aria-controls")).toBe(archived.id);
    expect(archived.getAttribute("aria-labelledby")).toBe(fold.id);
  });

  it("keeps a pinned thread in Pinned whatever its state, and its badge still shows it", async () => {
    await draw();
    expect(rowsIn("needsYou")).not.toContain("n-pin");
    expect(row("n-pin").dataset.status).toBe("waiting");
  });

  it("is one listbox with the four sections as named groups of options", async () => {
    await draw();
    const listbox = document.querySelector<HTMLElement>('[data-panel-pane="threads"] [role="listbox"]')!;
    expect(listbox.getAttribute("aria-label")).toBe(t("panel.list"));
    const groups = [...listbox.querySelectorAll<HTMLElement>(':scope > [role="group"]')];
    expect(groups.map((group) => document.getElementById(group.getAttribute("aria-labelledby")!)?.textContent))
      .toEqual([t("panel.section.pinned"), t("panel.section.needsYou"), t("panel.section.inProgress"), t("panel.section.recent")]);
    expect(groups.map((group) => group.dataset.panelSection)).toEqual(["pinned", "needsYou", "inProgress", "recent"]);
    for (const group of groups) expect(group.querySelectorAll('[role="option"]').length).toBeGreaterThan(0);
    expect(document.querySelectorAll('[data-panel-pane="threads"] [role="radiogroup"], [data-panel-pane="threads"] [role="tablist"], [role="application"]')).toHaveLength(0);
  });

  it("gives each section an icon and the number of its threads", async () => {
    await draw();
    const labels = [...document.querySelectorAll<HTMLElement>("[data-panel-section] > [data-panel-section-label]")];
    expect(labels.map((label) => label.querySelector("[data-panel-section-count]")?.textContent)).toEqual(["2", "2", "2", "4"]);
    const icons = labels.map((label) => label.querySelector("svg")?.innerHTML);
    expect(icons.every(Boolean)).toBe(true);
    expect(new Set(icons).size).toBe(4);
    for (const label of labels) expect(label.parentElement!.className).toContain("not-first:border-t");
    expect(document.querySelector('[data-panel-section="archived"]')!.parentElement!.className).toContain("not-first:border-t");
  });

  it("draws no empty section", async () => {
    await draw("room-1");
    expect([...document.querySelectorAll<HTMLElement>("[data-panel-section]")].map((el) => el.dataset.panelSection)).toEqual(["inProgress", "recent"]);
  });
});
