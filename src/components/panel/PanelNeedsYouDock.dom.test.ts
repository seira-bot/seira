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
const { BotEditorStore, reducer } = await import("@/state/store");

const LONG = "The pricing page and the checkout page read the same footer. ".repeat(4).trim();
const asked = { id: "u1", role: "user", kind: "text", at: 1_000, text: "Fix the footer" };
const card = { id: "q1", role: "bot", kind: "options", at: 2_000, text: "", card: { title: "Question", subtitle: LONG, options: ["Yes", "No"], requestId: "req-1", requestType: "question" } };
const question = [asked, card] as unknown as Message[];
const failed = [asked, { id: "e1", role: "bot", kind: "activity", at: 2_000, text: "", tool: { name: "error: The deploy server refused the upload", ok: false } }] as unknown as Message[];
const approval = [asked, { id: "a1", role: "bot", kind: "options", at: 2_000, text: "", card: { title: "Bash", subtitle: "npm run deploy", tool: "Bash", options: ["Allow", "Deny"], requestId: "req-2" } }] as unknown as Message[];

const bot = (messages: Message[]) => ({
  id: "atlas", threadId: "atlas-main", name: "Atlas", title: "", description: "", color: "green", notifications: true, unread: false, busy: false, messages,
  modelSelection: { instanceId: "test", model: "m" },
  tasks: [{ threadId: "atlas-main", title: "First", createdAt: 1 }],
}) as unknown as Bot;

let done = () => {};
let width = 390;

function Host({ start }: { start: AppState }) {
  const [state, dispatch] = useReducer(reducer, start);
  const value = { state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} };
  return createElement(BotEditorStore, { value, children: createElement(App) });
}

const mount = (mode: InterfaceMode, messages: Message[]) => {
  setInterfaceMode(mode);
  const start: AppState = { ...initialState, connected: true, hydrated: true, selectedId: "atlas", activeView: "chat", bots: [bot(messages)] };
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  flushSync(() => root.render(createElement(Host, { start })));
  done = () => { flushSync(() => root.unmount()); container.remove(); };
};
const waitFor = async (selector: string) => {
  for (let i = 0; i < 150 && !document.querySelector(selector); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
  return document.querySelector<HTMLElement>(selector);
};

beforeEach(() => {
  width = 390;
  window.history.replaceState(null, "", "/?bot=atlas&thread=atlas-main");
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  vi.stubGlobal("matchMedia", (query: string) => {
    const min = /min-width:\s*(\d+)/.exec(query), max = /max-width:\s*([\d.]+)/.exec(query);
    return { matches: min ? width >= Number(min[1]) : max ? width <= Number(max[1]) : false, media: query, addEventListener: () => {}, removeEventListener: () => {} };
  });
  Object.defineProperty(window, "innerWidth", { configurable: true, get: () => width });
});

afterEach(() => {
  done();
  done = () => {};
  document.body.innerHTML = "";
});

describe("the Needs-you card in Panel on a phone", () => {
  it.each([["question", question, "The pricing page"], ["failed", failed, "refused the upload"]] as const)("docks a %s above the message box, outside the transcript", async (kind, messages, words) => {
    mount("panel", messages);
    const docked = await waitFor(`[data-needs-you-dock] [data-needs-you="${kind}"]`);
    expect(docked).not.toBeNull();
    expect(docked!.closest('[role="log"]')).toBeNull();
    expect(docked!.querySelector("[data-needs-you-question]")?.textContent).toContain(words);
    const log = document.querySelector('main[data-look=chat] [role="log"]')!;
    expect(log.querySelector("[data-needs-you-docked]")).not.toBeNull();
    expect(log.querySelector("[data-needs-you], [data-ask-card=pending], [data-error-card]")).toBeNull();
  });

  it("keeps the whole question in the docked card's fixed part, not only its heading", async () => {
    mount("panel", question);
    const fixed = await waitFor("[data-needs-you-dock] [data-needs-you-question]");
    expect(fixed?.textContent).toContain(LONG);
    expect(fixed?.querySelector("[data-ask-choice]")).toBeNull();
  });

  it("draws an approval as a Needs-you card at the message box", async () => {
    mount("panel", approval);
    const docked = await waitFor('[data-needs-you="approval"]');
    expect(docked?.querySelector("[data-needs-you-question]")?.textContent).toContain("npm run deploy");
    expect(docked?.closest('[role="log"]')).toBeNull();
  });

  it("leaves a question the person has written past in the transcript", async () => {
    mount("panel", [...question, { id: "u2", role: "user", kind: "text", at: 3_000, text: "Later" } as unknown as Message]);
    await waitFor("[data-ask-card=pending]");
    expect(document.querySelector("[data-needs-you-dock]")?.childElementCount).toBe(0);
    expect(document.querySelector('[role="log"] [data-ask-card=pending]')).not.toBeNull();
  });

  it("keeps the card in the transcript in a wide window", async () => {
    width = 1280;
    mount("panel", question);
    expect((await waitFor('[data-needs-you="question"]'))?.closest('[role="log"]')).not.toBeNull();
  });

  it.each(["simple", "advanced"] as const)("leaves %s on a phone as it was", async (mode) => {
    mount(mode, question);
    const ask = await waitFor("[data-ask-card=pending]");
    expect(ask?.closest('[role="log"]')).not.toBeNull();
    expect(document.querySelector("[data-needs-you], [data-needs-you-question], [data-panel-phone]")).toBeNull();
  });
});
