// @vitest-environment happy-dom
// The format toolbar in the real composer.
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
const media = vi.hoisted(() => ({ phone: false }));
vi.mock("@/lib/use-media-query", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/lib/use-media-query")>();
  return { ...original, useMediaQuery: (query: string) => query === original.PHONE_LAYOUT && media.phone };
});
vi.mock("./CallView", () => ({ CallButton: () => null }));

import { Composer } from "./Composer";

const bot: Bot = {
  id: "toolbar-bot", threadId: "toolbar-thread", name: "Atlas", title: "", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [],
  modelSelection: { instanceId: ENGINE, model: "fake" },
};
const draftId = `bot:${bot.id}:${bot.threadId}`;

describe("the format toolbar", () => {
  let root: Root;
  let container: HTMLDivElement;
  let frames: FrameRequestCallback[] = [];

  const mount = () => {
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
    flushSync(() => root.render(createElement(Composer, { bot })));
    // The box takes the focus a frame after the chat opens.
    frames.splice(0).forEach((run) => run(0));
  };
  const unmount = () => {
    flushSync(() => root.unmount());
    container.remove();
  };

  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
    vi.spyOn(HTMLElement.prototype, "scrollIntoView").mockImplementation(() => {});
    frames = [];
    vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => frames.push(run));
    media.phone = false;
    localStorage.clear();
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    mount();
  });

  afterEach(() => {
    unmount();
    restoreComposerDraft(draftId, { text: "", attachments: [] });
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  const toolbar = () => container.querySelector<HTMLElement>('[role="toolbar"][aria-label="Formatting"]');
  const buttons = () => [...toolbar()!.querySelectorAll("button")];
  const button = (name: string) => buttons().find((one) => one.getAttribute("aria-label") === name)!;
  const box = () => container.querySelector("textarea")!;
  const click = (target: HTMLElement) => {
    flushSync(() => target.click());
    frames.splice(0).forEach((run) => run(0));
  };
  function select(text: string, from: number, to: number) {
    flushSync(() => restoreComposerDraft(draftId, { text, attachments: [] }));
    box().focus();
    box().setSelectionRange(from, to);
    flushSync(() => document.dispatchEvent(new Event("selectionchange")));
  }

  it("shows over selected words only", () => {
    expect(toolbar()).toBeNull();
    select("a word", 2, 2);
    expect(toolbar()).toBeNull();
    select("a word", 2, 6);
    expect(toolbar()).not.toBeNull();
    select("a word", 1, 2);
    expect(toolbar(), "a space is no word").toBeNull();
  });

  it("waits until a drag over the words ends", () => {
    select("a word", 0, 0);
    box().dispatchEvent(new Event("pointerdown", { bubbles: true }));
    select("a word", 2, 6);
    expect(toolbar()).toBeNull();
    box().dispatchEvent(new Event("pointerup", { bubbles: true }));
    flushSync(() => frames.splice(0).forEach((run) => run(0)));
    expect(toolbar()).not.toBeNull();
  });

  it("closes on Escape until the selection changes, and when the focus leaves", () => {
    select("a word", 2, 6);
    flushSync(() => box().dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(toolbar()).toBeNull();
    select("a word", 0, 6);
    expect(toolbar()).not.toBeNull();
    flushSync(() => container.querySelector<HTMLButtonElement>('button[aria-label="Add"]')!.focus());
    expect(toolbar()).toBeNull();
  });

  it("has the seven buttons in order, and names the shortcut of those that have one", () => {
    select("a word", 2, 6);
    expect(buttons().map((one) => one.title)).toEqual(["Bold (Ctrl+B)", "Italic (Ctrl+I)", "Link", "List", "Quote", "Code (Ctrl+E)", "Code block"]);
    expect(button("Bold").getAttribute("aria-keyshortcuts")).toBe("Control+B");
  });

  it.each([
    ["Bold", "a **word**"],
    ["Italic", "a _word_"],
    ["Code", "a `word`"],
    ["Code block", "a \n```\nword\n```"],
    ["Quote", "> a word"],
    ["List", "- a word"],
    ["Link", "a [word]()"],
  ])("%s formats the selection, and a second press removes it", (name, formatted) => {
    select("a word", 2, 6);
    click(button(name));
    expect(box().value).toBe(formatted);
    expect(document.activeElement).toBe(box());
    if (name === "Link") return;
    expect(box().value.slice(box().selectionStart, box().selectionEnd)).toBe("word");
    click(button(name));
    expect(box().value).toBe(name === "Code block" ? "a \nword" : "a word");
    expect(box().value.slice(box().selectionStart, box().selectionEnd)).toBe("word");
  });

  it("does not take the focus from the message box on a press of the mouse", () => {
    select("a word", 2, 6);
    for (const target of [button("Bold")]) {
      const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      target.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
    }
  });

  it("comes after the message box and before the bar in the Tab order, as one stop", () => {
    select("a word", 2, 6);
    const stops = [...container.querySelectorAll<HTMLElement>("textarea, button")].filter((one) => one.tabIndex >= 0);
    const at = stops.indexOf(box());
    expect(stops.slice(at + 1, at + 3).map((one) => one.getAttribute("aria-label"))).toEqual(["Bold", "Add"]);
  });

  it("moves with the arrows, Home and End, and keeps the last button as the Tab stop", () => {
    select("a word", 2, 6);
    const key = (name: string) => flushSync(() => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })));
    const at = () => document.activeElement!.getAttribute("aria-label");
    button("Bold").focus();
    const walked = ["ArrowRight", "ArrowRight", "ArrowRight", "ArrowRight", "ArrowRight", "ArrowRight", "ArrowRight", "ArrowLeft", "Home", "End"].map((name) => { key(name); return at(); });
    expect(walked).toEqual(["Italic", "Link", "List", "Quote", "Code", "Code block", "Bold", "Code block", "Bold", "Code block"]);
    expect(buttons().filter((one) => one.tabIndex === 0)).toEqual([button("Code block")]);
  });

  it("lets a press end an input method's composition before it formats", () => {
    select("word", 0, 4);
    box().dispatchEvent(new Event("compositionstart", { bubbles: true }));
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    button("Bold").dispatchEvent(down);
    expect(down.defaultPrevented, "the box loses the focus").toBe(false);
    click(button("Bold"));
    expect(box().value).toBe("word");
    box().dispatchEvent(new Event("compositionend", { bubbles: true }));
    click(button("Bold"));
    expect(box().value).toBe("**word**");
  });

  it("sits under the one-row message box on a phone, after every other control", () => {
    unmount();
    media.phone = true;
    mount();
    select("a word", 2, 6);
    expect([...container.querySelectorAll("button")].slice(-7)).toEqual(buttons());
  });
});
