// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";

const fixture = vi.hoisted(() => ({ advanced: false }));

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, instances: [{ instanceId: "test", driverKind: "codex", displayName: "Test" } as InstanceInfo] }, dispatch: vi.fn() }) };
});
vi.mock("./DesktopCapabilities", () => ({
  useDesktopCapabilities: () => ({ capabilities: { dictation: { available: false }, host: { packaged: true, platform: "other" }, localComputer: { available: false, reasonCode: "x", message: "" } }, ready: true }),
  useCaptionChrome: () => ({}),
}));
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/thread-preferences", () => ({ useShowThreads: () => false, useShowThreadsChoice: () => false, setShowThreads: vi.fn() }));
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => fixture.advanced, setAdvancedMode: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => true, useReactor: () => "user" }));
vi.mock("./CitationUI", () => ({ CitationSelectionToolbar: () => null, SentCitations: () => null }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("./ApprovalModeSelector", () => ({ ApprovalModeSelector: () => null }));

const { ChatView } = await import("./ChatView");
const { formatDateTime } = await import("@/lib/clock-time");
const { setLocale } = await import("@/lib/i18n");

const asked = new Date(2026, 11, 12, 21, 4).getTime();
const answered = new Date(2026, 11, 13, 2, 30).getTime();
const bot: Bot = {
  id: "bot", threadId: "selected", name: "Sample", title: "", description: "", color: "yellow",
  notifications: true, unread: false, busy: false, messages: [
    { id: "u", role: "user", kind: "text", at: asked, text: "when did the report run?" },
    { id: "b", role: "bot", kind: "text", at: answered, text: "the nightly report ran" },
  ],
  modelSelection: { instanceId: "test", model: "profile-default" },
  tasks: [{ threadId: "selected", title: "Selected", createdAt: 1, busy: false, activity: "idle", modelSelection: { instanceId: "test", model: "thread-model" }, approvalMode: "ask" }],
};

let host: HTMLDivElement;
let root: Root;
const render = () => flushSync(() => root.render(createElement(ChatView, { bot })));
const row = (id: string) => host.querySelector(`[data-mid="${id}"]`)!;

beforeEach(() => {
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  fixture.advanced = false;
});

describe("the date and time of each message in a bot chat", () => {
  it("writes the month, day and time", () => {
    expect(formatDateTime(asked)).toMatch(/^Dec 12, 9:04\s?PM$/);
    setLocale("pt-br");
    expect(formatDateTime(asked)).toContain("21:04");
    expect(formatDateTime(asked)).toContain("12");
  });

  it("shows the person's message date and time without a hover, and the bot's turn date and time in its head", () => {
    render();
    const mine = row("u").querySelector("[data-message-time]")!;
    expect(mine.textContent).toBe(formatDateTime(asked));
    expect(mine.className).not.toContain("opacity-0");
    expect(row("b").querySelector("[data-turn-head]")!.textContent).toContain(formatDateTime(answered));
  });

  it("keeps both in Advanced mode", () => {
    fixture.advanced = true;
    render();
    expect(row("u").querySelector("[data-message-time]")!.textContent).toBe(formatDateTime(asked));
    expect(row("b").querySelector("[data-turn-head]")!.textContent).toContain(formatDateTime(answered));
  });
});
