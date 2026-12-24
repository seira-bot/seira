// @vitest-environment happy-dom
import { createElement, useReducer, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initialState, type AppState, type Bot, type Message } from "@/state/store";
import type { InterfaceMode } from "@/lib/interface-mode";

vi.mock("@/state/store", async (original) => ({
  ...await original<typeof import("@/state/store")>(),
  StoreProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock("@/lib/analytics", () => ({ initAnalytics: () => {}, track: () => {}, emailGateDone: () => true }));

const stored = new Map<string, string>([["seira-skin", "midnight"]]);
vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, String(value)), removeItem: (key: string) => void stored.delete(key) });
const { default: App } = await import("@/App");
const { setInterfaceMode } = await import("@/lib/interface-mode");
const { setPanelThreadListHidden, } = await import("@/lib/panel-thread-list");
const { BotEditorStore, reducer } = await import("@/state/store");
// The app loads these panes when they open. On a busy computer the first load takes longer than `waitFor` waits.
await Promise.all([import("@/components/InspectorPanel"), import("@/components/BotSettingsDialog")]);

const tool = (id: string, at: number, name: string): Message => ({ id, role: "bot", kind: "activity", at, text: "", tool: { name, ok: true, input: "{}" } }) as unknown as Message;

/** A finished turn with two tools and a code block, then a turn that failed. */
const failedThread: Message[] = [
  { id: "u1", role: "user", kind: "text", at: 1_000, text: "Check the build" },
  { id: "u2", role: "user", kind: "text", at: 1_500, text: "and the tests" },
  tool("t1", 2_000, "Bash"),
  tool("t2", 3_000, "Read"),
  { id: "b1", role: "bot", kind: "text", at: 4_000, text: "Done.\n\n```ts\nconst a = 1;\n```" },
  { id: "d1", role: "bot", kind: "digest", at: 4_001, text: "", digest: { turnId: "turn-1", botId: "atlas", threadId: "atlas-main", at: 4_001, durationMs: 3_000, tools: [{ name: "Bash", count: 1 }, { name: "Read", count: 1 }], toolCalls: 2, memory: [], reply: "Done.", hookCoverage: "full" } },
  { id: "u3", role: "user", kind: "text", at: 5_000, text: "Deploy it" },
  { id: "e1", role: "bot", kind: "activity", at: 6_000, text: "", tool: { name: "error: The deploy server refused the upload", ok: false } },
] as unknown as Message[];

const question: Message[] = [
  { id: "q0", role: "user", kind: "text", at: 1_000, text: "Fix the footer" },
  { id: "q1", role: "bot", kind: "options", at: 2_000, text: "", card: { title: "Your bot has a question", subtitle: "Apply the fix to the pricing page?", options: ["Yes", "No"], requestId: "req-1", requestType: "question" } },
] as unknown as Message[];

const bot = (id: string, name: string, messages: Message[]) => ({
  id, threadId: `${id}-main`, name, title: "", description: "", color: "green", notifications: true, unread: false, busy: false, messages,
  modelSelection: { instanceId: "test", model: "m" },
  tasks: [{ threadId: `${id}-main`, title: "First", createdAt: 1 }],
}) as unknown as Bot;

let done = () => {};

function Host({ start }: { start: AppState }) {
  const [state, dispatch] = useReducer(reducer, start);
  const value = { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  return createElement(BotEditorStore, { value, children: createElement(App) });
}

const mount = (mode: InterfaceMode, transcript = failedThread) => {
  setInterfaceMode(mode);
  const start: AppState = {
    ...initialState, connected: true, hydrated: true, selectedId: "atlas", activeView: "chat",
    bots: [bot("atlas", "Atlas", transcript)],
  };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  flushSync(() => root.render(createElement(Host, { start })));
  done = () => { flushSync(() => root.unmount()); container.remove(); };
};
const waitFor = async (selector: string) => {
  for (let i = 0; i < 150 && !document.querySelector(selector); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  return document.querySelector(selector);
};
const chat = () => document.querySelector<HTMLElement>("main[data-look=chat]")!;
const userRows = () => Array.from(chat().querySelectorAll<HTMLElement>('[data-look="message-user"]'));

beforeEach(() => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  vi.stubGlobal("matchMedia", (query: string) => {
    const min = /min-width:\s*(\d+)/.exec(query), max = /max-width:\s*([\d.]+)/.exec(query);
    const matches = min ? 1280 >= Number(min[1]) : max ? 1280 <= Number(max[1]) : false;
    return { matches, media: query, addEventListener: () => {}, removeEventListener: () => {} };
  });
  Object.defineProperty(window, "innerWidth", { configurable: true, value: 1280 });
  for (const name of Array.from(stored.keys())) if (name !== "seira-skin") stored.delete(name);
  setPanelThreadListHidden(false);
});

afterEach(() => {
  done();
  done = () => {};
  document.body.innerHTML = "";
});

describe("Panel's own chat", () => {
  it("draws flat rows, one collapsed activity line per turn and no turn receipt or context chip", async () => {
    mount("panel");
    await waitFor("[data-flat-row]");
    const rows = userRows();
    expect(rows.length).toBe(3);
    for (const row of rows) {
      expect(row.dataset.flatRow).toBe("");
      expect(row.className).toContain("items-start");
      expect(row.querySelector(".bg-bubble-user")).toBeNull();
    }
    // One head per run of the person's messages: the follow-up sits under the first.
    expect(chat().querySelectorAll("[data-person-head]").length).toBe(2);
    expect(chat().querySelector("[data-person-head]")?.textContent).toContain("You");

    const runs = chat().querySelectorAll<HTMLElement>("[data-activity-run]");
    expect(runs.length).toBe(1);
    const line = runs[0]!.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(line.getAttribute("aria-expanded")).toBe("false");
    expect(line.textContent).toContain("Used 2 tools");
    flushSync(() => line.click());
    expect(line.getAttribute("aria-expanded")).toBe("true");
    expect(runs[0]!.querySelector("[data-open-run-log]")?.textContent).toBe("Open the full Run log");

    expect(chat().querySelector("[data-turn-card]")).toBeNull();
    expect(chat().querySelector('[data-testid="view-trace"]')).toBeNull();
    expect(chat().querySelector('[data-testid="digest-chip"]')).toBeNull();
    expect(chat().querySelector("[data-composer-context]")).toBeNull();
    expect(chat().querySelector('[data-look="composer"] [data-composer-plus], [data-look="composer"] button[aria-haspopup="menu"]')).not.toBeNull();
    // Advanced's code block: the bordered plate with the language label.
    const code = await waitFor('main[data-look=chat] [data-look="code-block"]');
    expect(code?.className).toContain("bg-inset");
  });

  it("moves the turn's receipt to pane 4: Last turn in Details and View trace in Run log", async () => {
    mount("panel");
    await waitFor("[data-panel-pane-button]");
    flushSync(() => document.querySelector<HTMLButtonElement>('[data-panel-pane-button="log"]')!.click());
    const log = await waitFor('[data-panel-pane="context"] [data-panel-last-turn]');
    expect(log?.textContent).toContain("Last turn");
    expect(log?.textContent).toContain("2 steps");
    expect(log?.querySelector('[data-testid="view-trace"]')).not.toBeNull();
    flushSync(() => document.querySelector<HTMLButtonElement>('[data-panel-pane-button="details"]')!.click());
    const details = await waitFor('[data-panel-pane="context"][data-panel-pane-view="details"] [data-panel-last-turn]');
    expect(details?.textContent).toContain("2 steps");
    expect(details?.querySelector('[data-testid="view-trace"]')).toBeNull();
  });

  it("makes the newest failure a Needs-you card with Open Run log and Reply instead", async () => {
    mount("panel");
    const card = await waitFor('[data-needs-you="failed"]');
    expect(card).not.toBeNull();
    expect(card!.getAttribute("aria-label")).toBe("Needs you · Failed");
    expect(card!.textContent).toContain("The deploy server refused the upload");
    const actions = Array.from(card!.querySelectorAll("[data-needs-you-actions] button")).map((button) => button.textContent);
    expect(actions).toEqual(["Open Run log", "Reply instead"]);
  });

  it("makes a pending question a Needs-you card", async () => {
    mount("panel", question);
    const card = await waitFor('[data-needs-you="question"]');
    expect(card?.getAttribute("aria-label")).toBe("Needs you · Question");
    expect(card?.textContent).toContain("Apply the fix to the pricing page?");
  });

  it.each(["simple", "advanced"] as const)("leaves %s's chat as it was", async (mode) => {
    mount(mode);
    await waitFor('[data-look="message-user"]');
    expect(chat().querySelector("[data-flat-row]")).toBeNull();
    expect(chat().querySelector("[data-person-head]")).toBeNull();
    expect(chat().querySelector("[data-needs-you]")).toBeNull();
    expect(chat().querySelector("[data-panel-activity]")).toBeNull();
    for (const row of userRows()) expect(row.className).toContain("items-end");
    if (mode === "advanced") {
      expect(chat().querySelector("[data-turn-card]")).not.toBeNull();
      expect(chat().querySelector("[data-composer-context]")).not.toBeNull();
    }
  });
});
