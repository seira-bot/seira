// @vitest-environment happy-dom
import { createElement as h, useRef } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSettingsMotion } from "./SettingsMotion";
import type { SettingsPageId } from "./settings-index";

const pages = ["overview", "ai", "appearance"] as const;
const runs: { node: HTMLElement; frames: Keyframe[]; timing: KeyframeAnimationOptions; cancel: () => void }[] = [];
const nativeAnimate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "animate");
let host: HTMLElement;
let root: Root;

function Sheet({ page, narrow, list }: { page: SettingsPageId; narrow: boolean; list: boolean }) {
  const dialog = useRef<HTMLDivElement>(null);
  useSettingsMotion(dialog, page, narrow, list);
  return h("div", { ref: dialog, style: { direction: "rtl" } },
    (!narrow || list) && h("nav", null, pages.map((id) => h("button", { key: id, "data-settings-page": id },
      page === id && !narrow && h("span", { "data-settings-indicator": "" }), id))),
    !list && h("header", { "data-settings-header": "" }, page),
    !list && h("main", { key: page, "data-settings-page-body": page }, [1, 2, 3].map((id) => h("section", { key: id }, id))));
}

function open(page: SettingsPageId, narrow = false, list = false) {
  flushSync(() => root.render(h(Sheet, { page, narrow, list })));
}

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const top = pages.findIndex((page) => page === this.closest("button")?.dataset.settingsPage) * 40;
    return { top, bottom: top + 32, height: 32, left: 0, right: 100, width: 100, x: 0, y: top, toJSON: () => ({}) };
  });
  Object.defineProperty(HTMLElement.prototype, "animate", {
    configurable: true,
    value(this: HTMLElement, frames: Keyframe[], timing: KeyframeAnimationOptions) {
      let rejectFinished!: (error: DOMException) => void;
      const finished = new Promise<never>((_, reject) => { rejectFinished = reject; });
      const cancel = vi.fn(() => rejectFinished(new DOMException("Cancelled", "AbortError")));
      runs.push({ node: this, frames, timing, cancel });
      return { cancel, finished, effect: { getComputedTiming: () => ({ progress: 0.5 }) } };
    },
  });
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  runs.length = 0;
  delete document.documentElement.dataset.reducedMotion;
  if (nativeAnimate) Object.defineProperty(HTMLElement.prototype, "animate", nativeAnimate);
  else Reflect.deleteProperty(HTMLElement.prototype, "animate");
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Settings navigation motion", () => {
  it("stages the new sections without moving focus or keeping the previous page", () => {
    open("overview");
    expect(runs).toHaveLength(0);
    const button = host.querySelector<HTMLElement>('[data-settings-page="ai"]')!;
    button.focus();
    open("ai");
    expect(document.activeElement).toBe(button);
    expect(host.querySelectorAll("main")).toHaveLength(1);
    expect(runs[0].node).toBe(button.querySelector("[data-settings-indicator]"));
    expect(runs[0].timing.duration).toBe(300);
    expect(runs.filter(({ node }) => node.matches("section")).map(({ timing }) => Number(timing.delay) + Number(timing.duration))).toEqual([410, 442, 474]);
    open("ai");
    expect(runs).toHaveLength(5);
  });

  it("continues from the current position when a second selection interrupts the first", () => {
    open("overview");
    open("ai");
    expect(runs[0].frames[0].transform).toBe("translateY(-40px)");
    const count = runs.length;
    open("appearance");
    for (const run of runs.slice(0, count)) expect(run.cancel).toHaveBeenCalledOnce();
    expect(runs[count].frames[0].transform).toBe("translateY(-60px)");
  });

  it("mirrors forward and back motion on a narrow right-to-left display", () => {
    open("overview", true, true);
    open("overview", true);
    expect(runs.find(({ node }) => node.matches("section"))?.frames[0].transform).toBe("translateX(-20px)");
    open("overview", true, true);
    expect(runs.find(({ node }) => node.matches("nav"))?.frames[0].transform).toBe("translateX(16px)");
  });

  it("respects the system preference", () => {
    vi.stubGlobal("matchMedia", () => ({ matches: true, addEventListener() {}, removeEventListener() {} }));
    open("overview");
    open("appearance");
    expect(runs).toHaveLength(0);
  });

  it("stops a running transition when the document requests reduced motion", async () => {
    open("overview");
    open("ai");
    const count = runs.length;
    expect(count).toBeGreaterThan(0);
    document.documentElement.dataset.reducedMotion = "true";
    await vi.waitFor(() => expect(runs[0].cancel).toHaveBeenCalled());
    open("appearance");
    expect(runs).toHaveLength(count);
  });
});
