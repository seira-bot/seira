// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, InstanceInfo } from "@/state/store";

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
vi.mock("@/lib/interface-mode", () => ({ useAdvancedMode: () => false, setAdvancedMode: vi.fn() }));
vi.mock("@/lib/cloud-guest", () => ({ useCanWriteIn: () => true, useReactor: () => "user" }));
vi.mock("./CitationUI", () => ({ CitationSelectionToolbar: () => null, SentCitations: () => null }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("./ApprovalModeSelector", () => ({ ApprovalModeSelector: () => null }));

const { ChatView } = await import("./ChatView");
const { noteLiveReplyEvent, resetLiveReplies } = await import("@/state/live-reply");
const { setLocale } = await import("@/lib/i18n");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot: Bot = {
  id: "bot", threadId: "selected", name: "Sample", title: "", description: "", color: "yellow",
  notifications: true, unread: false, busy: true, messages: [{ id: "u", role: "user", kind: "text", at: 1, text: "Summarise the P1 issues" }],
  modelSelection: { instanceId: "test", model: "profile-default" },
  tasks: [{ threadId: "selected", title: "Selected", createdAt: 1, busy: true, activity: "working", modelSelection: { instanceId: "test", model: "thread-model" }, approvalMode: "ask" }],
};
const box = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 400, width: 400, height, x: 0, y: top }) as DOMRect;

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("fetch", async () => new Response("{}", { headers: { "content-type": "application/json" } }));
  setLocale("en");
  resetLiveReplies();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  resetLiveReplies();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe("the line over a bot chat", () => {
  it("names the person's message while the answer still streams", async () => {
    await act(async () => { root.render(createElement(ChatView, { bot })); });
    await act(async () => {
      noteLiveReplyEvent({ type: "content.delta", streamKind: "assistant_text", eventId: "e1", threadId: "selected", itemId: "i1", turnId: "t1", delta: "A long answer that " } as unknown as Parameters<typeof noteLiveReplyEvent>[0]);
      await vi.advanceTimersByTimeAsync(50);
    });
    const drawn = (id: string) => host.querySelector(`[data-mid="${id}"]`)!.lastElementChild!;
    drawn("u").getBoundingClientRect = () => box(-500, 50);
    drawn("live:i1").getBoundingClientRect = () => box(-450, 2000);
    let scroller = drawn("u").parentElement!;
    while (!scroller.classList.contains("overflow-y-auto")) scroller = scroller.parentElement!;
    await act(async () => {
      scroller.scrollTop = 500;
      scroller.dispatchEvent(new Event("scroll"));
      await vi.advanceTimersByTimeAsync(50);
    });
    expect(host.querySelector("[data-reading-prompt]")?.textContent).toBe("Summarise the P1 issues");
  });
});
