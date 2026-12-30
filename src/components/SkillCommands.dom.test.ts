// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { restoreComposerDraft } from "@/lib/drafts";
import type * as Store from "@/state/store";

const requests: { url: URL; signal: AbortSignal; resolve: (body: unknown) => void; reject: (error: Error) => void }[] = [];
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof Store>();
  return {
    ...original,
    useStore: () => ({ state: { ...original.initialState, bots: [bot] }, dispatch: vi.fn() }),
  };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("./CallView", () => ({ CallButton: () => null }));

import { Composer } from "./Composer";

const bot: Store.Bot = {
  id: "writer", threadId: "first", name: "Writer", title: "", description: "", color: "blue",
  notifications: false, unread: false, messages: [], modelSelection: { instanceId: "default", model: "fake" },
  tasks: ["first", "second"].map((threadId) => ({ threadId, title: threadId, createdAt: 1, projectId: threadId })),
};
const draftIds = bot.tasks!.map(({ threadId }) => `bot:${bot.id}:${threadId}`);
const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
const host = document.createElement("div");
let root: Root;

function open(threadId: string, overrides: Partial<Store.Bot> = {}) {
  act(() => root.render(createElement(Composer, { bot: { ...bot, threadId, ...overrides } })));
  const input = host.querySelector("textarea")!;
  act(() => {
    input.setSelectionRange(input.value.length, input.value.length);
    input.dispatchEvent(new KeyboardEvent("keyup", { key: "/", bubbles: true }));
  });
  return input;
}

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
  requests.length = 0;
  vi.stubGlobal("fetch", (path: string, init?: RequestInit) => {
    const url = new URL(path, location.href);
    if (!url.pathname.endsWith("/skills")) return Promise.resolve(Response.json({}, { status: 404 }));
    const { promise, resolve, reject } = Promise.withResolvers<Response>();
    requests.push({ url, signal: init!.signal!, resolve: (body) => resolve(Response.json(body)), reject });
    return promise;
  });
  for (const id of draftIds) restoreComposerDraft(id, { text: "Use /", attachments: [] });
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  for (const id of draftIds) restoreComposerDraft(id, { text: "", attachments: [] });
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the open thread's skill commands", () => {
  it("keeps a late same-name answer from another project out of the picker and draft", async () => {
    open("first");
    const input = open("second");
    const [first, second] = requests;
    expect(first!.signal.aborted).toBe(true);
    expect(second!.url.pathname).toBe("/api/bots/writer/skills");
    expect(Object.fromEntries(second!.url.searchParams)).toEqual({ view: "commands", threadId: "second" });
    await act(async () => second!.resolve({
      commands: [{ name: "brief", description: "Second project" }, { name: "goal", description: "Reserved" }, { name: 7 }, null],
      skills: [{ name: "model-only", enabled: true }, { name: "disabled", enabled: false }, { name: "unsupported", enabled: true }],
    }));
    await act(async () => first!.resolve({ commands: [{ name: "brief", description: "First project" }] }));
    expect(options()).toHaveLength(1);
    expect(options()[0]!.textContent).toContain("Second project");
    act(() => options()[0]!.click());
    expect(input.value).toBe("Use /brief ");
    open("first");
    await act(async () => requests[2]!.resolve({ commands: [{ name: "brief", description: "First project" }] }));
    expect(options()[0]!.textContent).toContain("First project");
  });

  it("drops a loaded command on a thread or engine change and never falls back to the settings inventory", async () => {
    open("first");
    await act(async () => requests[0]!.resolve({ commands: [{ name: "report", description: "First project" }] }));
    expect(options()[0]!.textContent).toContain("/report");
    open("second");
    expect(options()).toEqual([]);
    await act(async () => requests[1]!.resolve({ commands: [{ name: "export", description: "Second project" }] }));
    expect(options()[0]!.textContent).toContain("/export");
    open("second", { modelSelection: { instanceId: "other", model: "fake" } });
    expect(options()).toEqual([]);
    await act(async () => requests[2]!.resolve({ skills: [{ name: "model-only", enabled: true }] }));
    expect(options()).toEqual([]);
    open("first");
    await act(async () => requests[3]!.reject(new Error("forbidden")));
    expect(options()).toEqual([]);
  });
});
