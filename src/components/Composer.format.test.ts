// @vitest-environment happy-dom
// Format shortcuts in the real composer: they wrap the selection and leave the other keys alone.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import { restoreComposerDraft } from "@/lib/drafts";

const ENGINE = "claude-3f0c2b1e-9d1a-4c55-8a51-0a3a6f1e2b7c";
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({
    state: { ...original.initialState, bots: [bot], instances: [{
      instanceId: ENGINE, driverKind: "claudeAgent", displayName: "Claude", capabilities: { agentsMcp: true },
    }] },
    dispatch: vi.fn(),
  }) };
});
vi.mock("@/lib/analytics", () => ({ track: vi.fn() }));
vi.mock("@/lib/use-owner-or-admin", () => ({ useOwnerOrAdmin: () => true }));
vi.mock("@/lib/keyboard-shortcuts", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/keyboard-shortcuts")>(),
  isMacPlatform: () => false,
}));
vi.mock("./CallView", () => ({ CallButton: () => null }));

import { Composer } from "./Composer";

const bot: Bot = {
  id: "format-bot", threadId: "format-thread", name: "Atlas", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: ENGINE, model: "fake" },
};
const draftId = `bot:${bot.id}:${bot.threadId}`;

describe("format shortcuts in the composer", () => {
  let root: Root;
  let container: HTMLDivElement;
  let frames: FrameRequestCallback[] = [];

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    frames = [];
    vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    flushSync(() => root.render(createElement(Composer, { bot })));
  });

  afterEach(() => {
    flushSync(() => root.unmount());
    container.remove();
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  function select(text: string, from: number, to: number) {
    flushSync(() => restoreComposerDraft(draftId, { text, attachments: [] }));
    const input = container.querySelector("textarea")!;
    input.setSelectionRange(from, to);
    return input;
  }
  function press(input: HTMLTextAreaElement, init: KeyboardEventInit) {
    const event = new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });
    flushSync(() => input.dispatchEvent(event));
    frames.splice(0).forEach((run) => run(0));
    return event;
  }

  it("makes the selected text bold with Ctrl+B", () => {
    const input = select("make this loud", 5, 9);
    const event = press(input, { key: "b", ctrlKey: true });
    expect(event.defaultPrevented).toBe(true);
    expect(input.value).toBe("make **this** loud");
    expect([input.selectionStart, input.selectionEnd]).toEqual([7, 11]);
  });

  it("makes it italic with Ctrl+I and code with Ctrl+E, and undoes a repeat", () => {
    const input = select("a word", 2, 6);
    press(input, { key: "i", ctrlKey: true });
    expect(input.value).toBe("a _word_");
    press(input, { key: "i", ctrlKey: true });
    expect(input.value).toBe("a word");
    press(input, { key: "e", ctrlKey: true });
    expect(input.value).toBe("a `word`");
  });

  it("leaves other keys and the other platform's key alone", () => {
    const input = select("make this loud", 5, 9);
    expect(press(input, { key: "b" }).defaultPrevented).toBe(false);
    expect(press(input, { key: "b", metaKey: true }).defaultPrevented).toBe(false);
    expect(press(input, { key: "k", ctrlKey: true }).defaultPrevented).toBe(false);
    expect(input.value).toBe("make this loud");
  });
});
