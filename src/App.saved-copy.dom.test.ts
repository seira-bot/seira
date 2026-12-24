// @vitest-environment happy-dom
import { createElement, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { setDraft } from "./lib/drafts";
import type { SavedCopy } from "./lib/saved-copy";
import { PHONE_LAYOUT } from "./lib/use-media-query";
import { initialState, type AppState, type Bot } from "./state/store";

const dispatch = vi.fn();
let state: AppState, copy: SavedCopy | null = null;
vi.mock("./state/store", async (original) => ({
  ...await original<typeof import("./state/store")>(),
  StoreProvider: ({ children }: { children: ReactNode }) => children,
  useStore: () => ({ state, dispatch, flushBotPatches: async () => null, refreshInstances: async () => {}, refreshModels: async () => {} }),
}));
vi.mock("./lib/saved-copy-page", async (original) => ({ ...await original<typeof import("./lib/saved-copy-page")>(), useSavedCopy: () => copy }));
vi.mock("./lib/analytics", () => ({ initAnalytics: () => {}, track: () => {}, emailGateDone: () => true }));
const { default: App } = await import("./App");

const saved: SavedCopy = {
  key: "k", format: 1, environmentId: "e", person: "owner", access: "owner", openedAt: 1, savedAt: 1,
  sections: [{ name: null, bots: [{ kind: "bot", id: "nova", name: "Nova", color: "blue", body: null, status: "working", unread: 1 }], rooms: [] }],
  chat: { ownerId: "nova", threadId: "main", name: "Nova", messages: [{ id: "m", mine: false, name: "", color: null, text: "Saved line", at: 1 }] },
};
let host: HTMLElement, root: Root;
const draw = () => flushSync(() => root.render(createElement(App)));

beforeEach(() => {
  vi.stubGlobal("fetch", () => new Promise(() => {}));
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  history.replaceState(null, "", "/");
  state = initialState;
  copy = null;
});
afterEach(() => { root.unmount(); host.remove(); vi.unstubAllGlobals(); });

it("keeps the loader on a first visit", () => {
  draw();
  expect(host.querySelector("[data-app-loading]")).not.toBeNull();
  expect(host.querySelector("[data-saved-copy]")).toBeNull();
});

it("shows the saved copy in place of the loader and the sidebar until the server has answered", () => {
  copy = saved;
  draw();
  expect(host.querySelector("[data-app-loading]")).toBeNull();
  expect(host.querySelector("[data-sidebar-root]")).toBeNull();
  expect(host.querySelector("[data-saved-copy]")?.textContent).toContain("Saved line");
  const list = host.querySelector("[data-saved-sidebar]")!;
  expect(list.querySelectorAll("ul button, ul a[href]")).toHaveLength(0);
  expect(list.querySelector("[data-sidebar-account]")?.closest("button")?.disabled).toBe(false);
  list.querySelector<HTMLButtonElement>('button[aria-label="Settings"]')!.click();
  expect(dispatch).toHaveBeenCalledWith({ type: "toggleAppSettings", open: true, section: "overview" });
  const bot = { id: "pepper", threadId: "main", name: "Pepper", title: "", description: "", color: "green", tasks: [], modelSelection: { instanceId: "i", model: "m" }, messages: [] } as unknown as Bot;
  state = { ...initialState, connected: true, hydrated: true, bots: [bot], selectedId: bot.id };
  draw();
  expect(host.querySelector("[data-saved-copy]")).toBeNull();
  expect(host.textContent).not.toContain("Saved line");
  expect(host.querySelector("[data-sidebar-root]")).not.toBeNull();
});

it("says that the server does not answer", async () => {
  vi.useFakeTimers();
  try {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("Failed to fetch")));
    copy = saved;
    draw();
    await vi.advanceTimersByTimeAsync(5_000);
    flushSync(() => {});
    expect(host.querySelector("[data-server-down]")).not.toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it("keeps You and Settings in a narrow window, where the list is hidden", () => {
  vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === PHONE_LAYOUT, media: query, addEventListener() {}, removeEventListener() {} }));
  copy = saved;
  draw();
  const main = host.querySelector("[data-saved-copy]")!;
  expect(main.querySelector("[data-sidebar-account]")).not.toBeNull();
  expect(main.querySelector('button[aria-label="Settings"]')).not.toBeNull();
  expect(host.querySelectorAll("[data-sidebar-account]")).toHaveLength(1);
});

it("keeps what is in the composer when the live view takes over", async () => {
  copy = saved;
  draw();
  const field = host.querySelector("textarea")!;
  flushSync(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Half a thought");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const bot = { id: "nova", threadId: "main", name: "Nova", title: "", description: "", color: "blue", tasks: [], modelSelection: { instanceId: "i", model: "m" }, messages: [] } as unknown as Bot;
  state = { ...initialState, connected: true, hydrated: true, bots: [bot], selectedId: bot.id };
  draw();
  const live = host.querySelector<HTMLTextAreaElement>('[data-tour="composer"] textarea')!;
  expect(live).not.toBe(field);
  expect(live.value).toBe("Half a thought");
});

it.each([["opens the chat the person typed in when the live app would open another", ["main", "phone-thread"], true], ["does not open it once that chat is gone", ["phone-thread"], false]])("%s", (_name, threads, opens) => {
  copy = saved;
  draw();
  const field = host.querySelector("textarea")!;
  flushSync(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, `Half a thought, still ${opens}`);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const bot = (id: string, threadId: string, tasks: string[]) => ({ id, threadId, name: id, title: "", description: "", color: "blue", tasks: tasks.map((one) => ({ threadId: one, title: one, createdAt: 1 })), modelSelection: { instanceId: "i", model: "m" }, messages: [] }) as unknown as Bot;
  state = { ...initialState, connected: true, hydrated: true, bots: [bot("pepper", "p", ["p"]), bot("nova", "phone-thread", threads)], selectedId: "pepper" };
  dispatch.mockClear();
  draw();
  if (opens) expect(dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "switchTask", botId: "nova", threadId: "main" }));
  else expect(dispatch.mock.calls.filter(([action]) => action.botId === "nova" || action.threadId === "main" || action.type === "notice")).toEqual([]);
});

it.each([
  ["words from an earlier visit", "", false, true], ["words from an earlier visit, but not over a link", "/?bot=pepper&thread=p", false, false],
  ["words typed now, also over a link", "/?bot=pepper&thread=p", true, true],
])("opens the chat with %s", (_name, address, typed, opens) => {
  if (address) history.replaceState(null, "", address);
  setDraft(localStorage, "bot:nova:main", "Half a thought from before");
  copy = saved;
  draw();
  const field = host.querySelector("textarea")!;
  expect(field.value).toBe("Half a thought from before");
  if (typed) flushSync(() => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, "Half a thought from before, and now");
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
  const bot = (id: string, threadId: string) => ({ id, threadId, name: id, title: "", description: "", color: "blue", tasks: [{ threadId, title: id, createdAt: 1 }], modelSelection: { instanceId: "i", model: "m" }, messages: [] }) as unknown as Bot;
  state = { ...initialState, connected: true, hydrated: true, bots: [bot("pepper", "p"), bot("nova", "main")], selectedId: "pepper" };
  dispatch.mockClear();
  draw();
  const revealed = dispatch.mock.calls.flatMap(([action]) => (action.type === "revealThread" ? [action.threadId] : []));
  expect(revealed.includes("main")).toBe(opens);
  if (address) expect(revealed).toContain("p");
});
