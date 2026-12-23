// @vitest-environment happy-dom
// The format toolbar in the real composer.
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot } from "@/state/store";
import { restoreComposerDraft } from "@/lib/drafts";
import { FORMAT_TOOLBAR_KEY, setFormatToolbarOpen } from "@/lib/format-toolbar-preference";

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
    setFormatToolbarOpen(false);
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

  const toggle = () => container.querySelector<HTMLButtonElement>('button[aria-label="Formatting"]')!;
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
    box().setSelectionRange(from, to);
  }

  it("is closed by default, and Aa opens and closes it", () => {
    expect(toolbar()).toBeNull();
    expect(toggle().getAttribute("aria-expanded")).toBe("false");
    click(toggle());
    expect(toggle().getAttribute("aria-expanded")).toBe("true");
    expect(toggle().getAttribute("aria-controls")).toBe(toolbar()!.id);
    click(toggle());
    expect(toolbar()).toBeNull();
  });

  it("remembers the choice", () => {
    click(toggle());
    expect(localStorage.getItem(FORMAT_TOOLBAR_KEY)).toBe("1");
    unmount();
    mount();
    expect(toolbar()).not.toBeNull();
    click(toggle());
    expect(localStorage.getItem(FORMAT_TOOLBAR_KEY)).toBe("0");
  });

  it("follows the choice made in another window", () => {
    localStorage.setItem(FORMAT_TOOLBAR_KEY, "1");
    flushSync(() => window.dispatchEvent(new StorageEvent("storage", { key: FORMAT_TOOLBAR_KEY })));
    expect(toolbar()).not.toBeNull();
  });

  it("has the seven buttons in order, and names the shortcut of those that have one", () => {
    click(toggle());
    expect(buttons().map((one) => one.title)).toEqual(["Bold (Ctrl+B)", "Italic (Ctrl+I)", "Code (Ctrl+E)", "Code block", "Quote", "List", "Link"]);
    expect(button("Bold").getAttribute("aria-keyshortcuts")).toBe("Control+B");
  });

  it.each([
    ["Bold", "a **word**", 2, 2],
    ["Italic", "a _word_", 1, 1],
    ["Code", "a `word`", 1, 1],
    ["Code block", "a \n```\nword\n```", 4, 4],
    ["Quote", "> a word", 2, 0],
    ["List", "- a word", 2, 0],
    ["Link", "a [word]()", 1, 3],
  ])("%s works with and without a selection, and a second press removes it", (name, formatted, caret, after) => {
    click(toggle());
    select("a word", 2, 6);
    click(button(name));
    expect(box().value).toBe(formatted);
    expect(document.activeElement).toBe(box());
    if (name !== "Link") expect(box().value.slice(box().selectionStart, box().selectionEnd)).toBe("word");
    click(button(name));
    expect(box().value).toBe(name === "Code block" ? "a \nword" : "a word");
    expect(box().value.slice(box().selectionStart, box().selectionEnd)).toBe("word");

    select("", 0, 0);
    click(button(name));
    expect([box().selectionStart, box().selectionEnd]).toEqual([caret, caret]);
    expect(box().value.length).toBe(caret + after);
    expect(document.activeElement).toBe(box());
    click(button(name));
    expect(box().value).toBe("");
  });

  it("does not take the focus from the message box on a press of the mouse", () => {
    click(toggle());
    for (const target of [toggle(), button("Bold")]) {
      const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
      target.dispatchEvent(down);
      expect(down.defaultPrevented).toBe(true);
    }
  });

  it("comes after the message box and before the bar in the Tab order, as one stop", () => {
    click(toggle());
    const stops = [...container.querySelectorAll<HTMLElement>("textarea, button")].filter((one) => one.tabIndex >= 0);
    const at = stops.indexOf(box());
    expect(stops.slice(at + 1, at + 4).map((one) => one.getAttribute("aria-label"))).toEqual(["Bold", "Add", "Formatting"]);
  });

  it("moves with the arrows, Home and End, and keeps the last button as the Tab stop", () => {
    click(toggle());
    const key = (name: string) => flushSync(() => document.activeElement!.dispatchEvent(new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true })));
    const at = () => document.activeElement!.getAttribute("aria-label");
    button("Bold").focus();
    const walked = ["ArrowRight", "ArrowRight", "ArrowRight", "ArrowRight", "ArrowRight", "ArrowRight", "ArrowRight", "ArrowLeft", "Home", "End"].map((name) => { key(name); return at(); });
    expect(walked).toEqual(["Italic", "Code", "Code block", "Quote", "List", "Link", "Bold", "Link", "Bold", "Link"]);
    expect(buttons().filter((one) => one.tabIndex === 0)).toEqual([button("Link")]);
  });

  it("lets a press end an input method's composition before it formats", () => {
    click(toggle());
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

  it("still opens when the browser refuses to store the choice", () => {
    vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => { throw new Error("full"); }, removeItem: () => {}, clear: () => {} });
    click(toggle());
    expect(toolbar()).not.toBeNull();
  });

  it("opens from the + menu on a phone", () => {
    unmount();
    media.phone = true;
    mount();
    click([...container.querySelectorAll<HTMLButtonElement>("button[aria-haspopup=menu]")][0]!);
    click([...document.querySelectorAll<HTMLElement>("[role^=menuitem]")].find((item) => item.textContent?.includes("Formatting"))!);
    expect(toolbar()).not.toBeNull();
  });

  it("sits under the one-row composer on a phone, after every other control", () => {
    unmount();
    media.phone = true;
    setFormatToolbarOpen(true);
    mount();
    expect(toggle()).toBeNull();
    expect([...container.querySelectorAll("button")].slice(-7)).toEqual(buttons());
  });
});
