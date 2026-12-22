// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { COPIED_MS, useCopied } from "./useCopied";

let root: Root;
let container: HTMLElement;
let mark: (what: string) => void;
function Probe() {
  const [copied, markCopied] = useCopied();
  mark = markCopied;
  return createElement("p", null, copied ?? "nothing");
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  container = document.createElement("div");
  root = createRoot(container);
  flushSync(() => root.render(createElement(Probe)));
});
afterEach(() => { root.unmount(); vi.useRealTimers(); });

const copy = (what: string) => flushSync(() => mark(what));
const wait = (ms: number) => flushSync(() => { vi.advanceTimersByTime(ms); });

describe("useCopied", () => {
  it("names what was copied for a moment", () => {
    copy("address");
    expect(container.textContent).toBe("address");
    wait(COPIED_MS);
    expect(container.textContent).toBe("nothing");
  });

  it("restarts the time when the same thing is copied again", () => {
    copy("address");
    wait(COPIED_MS - 100);
    copy("address");
    wait(COPIED_MS - 100);
    expect(container.textContent).toBe("address");
    wait(100);
    expect(container.textContent).toBe("nothing");
  });

  it("leaves no timer behind when the component goes away, also when the copy ends after that", () => {
    const before = vi.getTimerCount();
    copy("address");
    expect(vi.getTimerCount()).toBeGreaterThan(before);
    root.unmount();
    expect(vi.getTimerCount()).toBe(before);
    mark("address");
    expect(vi.getTimerCount()).toBe(before);
  });
});
