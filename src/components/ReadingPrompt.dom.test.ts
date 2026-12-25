// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { rulerTurns } from "@/lib/turn-ruler";
import type { Message } from "@/state/store";

const dispatch = vi.fn();
vi.mock("@/state/store-select", () => ({ useStoreDispatch: () => dispatch }));

const { ReadingPrompt } = await import("./ReadingPrompt");

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const say = (id: string, role: "user" | "bot", text: string) => ({ id, role, kind: "text", text, at: 0 }) as Message;
const messages = [
  say("u1", "user", "Summarise the P1 issues"), say("b1", "bot", "Long answer"),
  say("u2", "user", '<attached-file path="/data/a.pdf" name="Report.pdf" />'), say("b2", "bot", "Another long answer"),
];
const HEIGHTS: Record<string, number> = { u1: 50, b1: 1000, u2: 50, b2: 1000 };
const GLASS = 60;

let root: Root;
let scroller: HTMLElement;
let extra: HTMLElement | null = null;

const box = (top: number, height: number) => ({ top, bottom: top + height, left: 0, right: 400, width: 400, height, x: 0, y: top }) as DOMRect;

beforeEach(async () => {
  vi.useFakeTimers();
  dispatch.mockReset();
  const frame = document.createElement("div");
  frame.style.setProperty("--glass-top", `${GLASS}px`);
  scroller = document.createElement("div");
  scroller.getBoundingClientRect = () => box(0, 800);
  let top = GLASS;
  for (const [id, height] of Object.entries(HEIGHTS)) {
    const row = document.createElement("div");
    row.dataset.mid = id;
    const bubble = document.createElement("div");
    const start = top;
    bubble.getBoundingClientRect = () => box(start - scroller.scrollTop, height);
    row.append(bubble);
    scroller.append(row);
    top += height;
  }
  const host = document.createElement("div");
  frame.append(scroller, host);
  document.body.append(frame);
  root = createRoot(host);
  const turns = rulerTurns(messages, { speakerOf: () => undefined });
  await act(async () => { root.render(createElement(ReadingPrompt, { botId: "bot", threadId: "t", messages, turns, scrollRef: { current: scroller } })); });
  await scrollTo(0);
});

afterEach(async () => {
  await act(async () => root.unmount());
  document.body.innerHTML = "";
  extra = null;
  vi.useRealTimers();
});

async function scrollTo(top: number) {
  await act(async () => {
    scroller.scrollTop = top;
    scroller.dispatchEvent(new Event("scroll"));
    await vi.advanceTimersByTimeAsync(50);
  });
}
const line = () => document.querySelector<HTMLButtonElement>("[data-reading-prompt]");

describe("ReadingPrompt", () => {
  it("shows the message once it has scrolled away, and changes at the next turn", async () => {
    expect(line()).toBeNull();
    await scrollTo(5);
    expect(line(), "the message is still on the screen").toBeNull();
    await scrollTo(300);
    expect(line()?.textContent).toBe("Summarise the P1 issues");
    expect(line()?.getAttribute("aria-label")).toBe("Go to the message this answers: Summarise the P1 issues");
    await scrollTo(1040);
    expect(line(), "the next message is at the top").toBeNull();
    await scrollTo(1300);
    expect(line()?.textContent).toBe("Report.pdf");
    await scrollTo(0);
    expect(line()).toBeNull();
  });

  it("goes to the message on a click", async () => {
    await scrollTo(300);
    await act(async () => { line()!.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 })); });
    expect(dispatch).toHaveBeenCalledWith({ type: "focusMessage", threadId: "t", messageId: "u1" });
    expect(document.activeElement).not.toBe(scroller);
  });

  it("leaves the focus on the transcript after Enter", async () => {
    await scrollTo(300);
    line()!.focus();
    await act(async () => { line()!.click(); });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(document.activeElement).toBe(scroller);
  });

  it("takes no room in the transcript and is not announced", async () => {
    const before = scroller.innerHTML;
    await scrollTo(300);
    expect(scroller.innerHTML).toBe(before);
    expect(scroller.contains(line())).toBe(false);
    expect(line()!.closest(".absolute")).not.toBeNull();
    expect(line()!.closest("[aria-live], [role=status], [role=log]")).toBeNull();
  });

  it("makes way for a card that waits at the top", async () => {
    extra = document.createElement("div");
    extra.dataset.askCard = "pending";
    extra.getBoundingClientRect = () => box(GLASS, 200);
    scroller.append(extra);
    await scrollTo(300);
    expect(line()).toBeNull();
  });
});
