// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ActivityRow } from "@/lib/activity";
import type { Bot } from "@/state/store";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: original.initialState, dispatch: fixture.dispatch }) };
});

const { ActivityPanel } = await import("./ActivityPanel");

const NOTICE = "Only admins can see a bot's activity.";
const bot = {
  id: "scout", threadId: "thread-main", name: "Scout", title: "", description: "", soul: "", notifications: true, color: "green", unread: false, messages: [],
  tasks: [],
  modelSelection: { instanceId: "claude", model: "claude-opus-5-5" },
} as unknown as Bot;
const other = { ...bot, id: "pilot", threadId: "thread-pilot", name: "Pilot" } as unknown as Bot;

const row = (extra: Partial<ActivityRow>): ActivityRow =>
  ({ at: new Date().toISOString(), threadId: "thread-main", tool: "Bash", app: null, label: "Run a command", outcome: "ran", ...extra });

let host: HTMLDivElement;
let root: Root;
const fetchMock = vi.fn();
const respond = (rows: ActivityRow[]) => fetchMock.mockResolvedValue({ ok: true, json: () => Promise.resolve({ rows }) });
const mount = async (shown: Bot = bot) => {
  await act(async () => { root.render(createElement(ActivityPanel, { bot: shown })); });
};
const status = () => host.querySelector('[role="status"]');
const reloadButton = () => host.querySelector<HTMLButtonElement>('button[aria-label="Reload activity"]')!;

beforeEach(() => {
  fixture.dispatch.mockReset();
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

describe("ActivityPanel admin notice", () => {
  it("tells a member that only admins see the activity, in a status region", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 403 });
    await mount();
    expect(status()?.textContent).toBe(NOTICE);
    expect(host.textContent).not.toContain("403");
    expect(host.textContent).not.toContain("Couldn't load");
    expect(host.textContent).not.toContain("Loading…");
  });

  it("replaces the notice with the activity when the reload button succeeds", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 403 });
    await mount();
    const region = status();
    respond([row({ label: "Recovered" })]);
    await act(async () => { reloadButton().click(); });
    expect(status()).toBe(region);
    expect(region?.textContent).toBe("");
    expect(host.textContent).not.toContain("Only admins");
    expect(host.textContent).toContain("Recovered");
  });

  it("shows only the new error when a reload fails otherwise", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 403 });
    await mount();
    fetchMock.mockResolvedValue({ ok: false, status: 500 });
    await act(async () => { reloadButton().click(); });
    expect(status()?.textContent).toBe("");
    expect(host.textContent).toContain("Couldn't load: 500");
    expect(host.textContent).not.toContain("Only admins");
  });

  it("clears the notice when the bot changes and the new response is pending", async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 403 });
    await mount();
    expect(status()?.textContent).toBe(NOTICE);
    fetchMock.mockReset();
    fetchMock.mockReturnValue(new Promise(() => {}));
    await mount(other);
    expect(fetchMock.mock.calls[0]![0]).toBe("/api/bots/pilot/activity?limit=300&threadId=thread-pilot");
    expect(status()?.textContent).toBe("");
    expect(host.textContent).not.toContain("Only admins");
    expect(host.textContent).toContain("Loading…");
  });

  it("ignores a refusal that arrives after the bot changed", async () => {
    let refuse!: (value: unknown) => void;
    fetchMock.mockReturnValueOnce(new Promise((resolve) => { refuse = resolve; }));
    await mount();
    respond([row({ label: "Pilot work" })]);
    await mount(other);
    await act(async () => { refuse({ ok: false, status: 403 }); });
    expect(status()?.textContent).toBe("");
    expect(host.textContent).not.toContain("Only admins");
    expect(host.textContent).toContain("Pilot work");
  });
});
