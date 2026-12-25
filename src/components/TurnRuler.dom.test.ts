// @vitest-environment happy-dom
import { createElement, createRef } from "react";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import type { RulerTurn } from "@/lib/turn-ruler";

const dispatch = vi.fn();
vi.mock("@/state/store-select", () => ({ useStoreDispatch: () => dispatch }));

const { TurnRuler } = await import("./TurnRuler");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

beforeAll(() => {
  Object.defineProperty(HTMLElement.prototype, "clientHeight", { configurable: true, get() { return 600; } });
});

const turn = (id: string, prompt: string, extra: Partial<RulerTurn> = {}): RulerTurn => ({
  id, prompt, hasAttachments: false, answer: `Answer to ${prompt}`, at: 0, weight: 1, failed: false, pinned: false, ...extra,
});

const turns = [
  turn("t1", "Fix the build", { speaker: { name: "Nara", color: "purple" } }),
  turn("t2", "Summarise the P1 issues", { failed: true }),
  turn("t3", "", { hasAttachments: true, answer: "" }),
  turn("t4", "Ship it", { pinned: true }),
];

let root: Root | null = null;
let host: HTMLElement | null = null;

function mount(props: Partial<Parameters<typeof TurnRuler>[0]> = {}) {
  host = document.createElement("div");
  document.body.append(host);
  const scroller = document.createElement("div");
  host.append(scroller);
  const scrollRef = createRef<HTMLElement>() as { current: HTMLElement | null };
  scrollRef.current = scroller;
  root = createRoot(host);
  act(() => {
    root!.render(createElement(TurnRuler, {
      threadId: "thread-1", turns, busy: false, scrollRef, room: { shown: true, pad: null }, bottomInset: 80, advanced: true, showSpeakers: true, ...props,
    }));
  });
  return host;
}

afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
  root = null;
  host = null;
  dispatch.mockReset();
});

const ticks = () => [...document.querySelectorAll<HTMLButtonElement>("[data-turn-tick]")];

describe("TurnRuler", () => {
  it("draws one labelled line per turn and marks where you are", () => {
    mount();
    expect(ticks().map((tick) => tick.getAttribute("aria-label"))).toEqual([
      "Turn 1 of 4: Fix the build",
      "Turn 2 of 4: Summarise the P1 issues",
      "Turn 3 of 4: Sent files",
      "Turn 4 of 4: Ship it",
    ]);
    expect(ticks()[3]!.getAttribute("aria-current")).toBe("location");
    expect(ticks()[1]!.dataset.state).toBe("failed");
  });

  it("hears the chat scroll, and brightens while it does", () => {
    vi.useFakeTimers();
    try {
      const scroller = document.createElement("div");
      const nav = mount({ advanced: false, scrollRef: { current: scroller } });
      const drawn = () => nav.querySelector("[data-turn-tick]")!.closest("nav")!.outerHTML;
      const quiet = drawn();
      act(() => { scroller.dispatchEvent(new Event("scroll")); });
      expect(drawn()).not.toBe(quiet);
      act(() => { vi.advanceTimersByTime(5000); });
      expect(drawn()).toBe(quiet);
    } finally {
      vi.useRealTimers();
    }
  });

  it("is one tab stop that arrow keys move through", () => {
    mount();
    expect(ticks().map((tick) => tick.tabIndex)).toEqual([-1, -1, -1, 0]);
    act(() => ticks()[3]!.focus());
    act(() => { ticks()[3]!.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true })); });
    expect(document.activeElement).toBe(ticks()[2]);
    act(() => { ticks()[2]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })); });
    expect(document.activeElement).toBe(ticks()[0]);
  });

  it("previews a turn on hover, with who answered in Advanced", () => {
    mount();
    act(() => { ticks()[0]!.dispatchEvent(new MouseEvent("mouseover", { bubbles: true })); });
    const card = document.querySelector("[data-turn-ruler-card]");
    expect(card?.textContent).toContain("Fix the build");
    expect(card?.textContent).toContain("Answer to Fix the build");
    expect(card?.textContent).toContain("Nara");
    expect(ticks()[0]!.getAttribute("aria-describedby")).toBe(card?.id);
  });

  it("keeps the Simple preview to the prompt and the answer", () => {
    mount({ advanced: false });
    act(() => ticks()[1]!.focus());
    const card = document.querySelector("[data-turn-ruler-card]");
    expect(card?.textContent).toContain("Summarise the P1 issues");
    expect(card?.textContent).toContain("This turn didn't finish");
    expect(card?.textContent).not.toContain("2/4");
  });

  it("lands on the turn's message when a line is clicked", () => {
    mount();
    act(() => ticks()[1]!.click());
    expect(dispatch).toHaveBeenCalledWith({ type: "focusMessage", threadId: "thread-1", messageId: "t2" });
  });

  it("pulses the last line while the bot works", () => {
    mount({ busy: true });
    expect(ticks()[3]!.dataset.state).toBe("running");
  });

  it("draws nothing without room", () => {
    mount({ room: { shown: false, pad: null } });
    expect(ticks()).toHaveLength(0);
  });
});
