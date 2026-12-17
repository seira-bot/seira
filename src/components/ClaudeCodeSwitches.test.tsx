// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/state/store", () => ({ api: vi.fn(), useStore: () => ({ state: { config: null }, dispatch: () => {} }) }));
const { ClaudeCodeSwitches } = await import("./ClaudeCodeSwitches");

let host: HTMLDivElement;
let root: Root;
beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

describe("how Claude bots run", () => {
  it("keeps both switches in view and the rest behind one button", () => {
    flushSync(() => root.render(createElement(ClaudeCodeSwitches)));
    expect(host.querySelectorAll('[role="switch"]')).toHaveLength(2);
    expect(host.textContent).toContain("How Claude bots run");
    expect(host.textContent).not.toContain("No terminal commands");
    const more = host.querySelector<HTMLButtonElement>("button[aria-expanded]")!;
    expect(more.getAttribute("aria-expanded")).toBe("false");
    flushSync(() => more.click());
    expect(more.getAttribute("aria-expanded")).toBe("true");
    for (const title of ["Approvals come as cards", "No work left running after a turn", "The bot's own memory", "No terminal commands"]) {
      expect(host.textContent).toContain(title);
    }
    expect(host.querySelectorAll('[role="switch"]')).toHaveLength(2);
  });
});
