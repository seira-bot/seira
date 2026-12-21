// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

const stored = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, String(value)),
  removeItem: (key: string) => void stored.delete(key) });
const { KeyboardShortcutsModal } = await import("./KeyboardShortcutsModal");
const { readSingleKeyShortcuts } = await import("@/lib/single-key-shortcuts");
const { setLocale, t } = await import("@/lib/i18n");

const container = document.createElement("div");
const root = createRoot(container);
beforeAll(() => {
  setLocale("en");
  document.body.append(container);
  HTMLDialogElement.prototype.showModal ??= function showModal(this: HTMLDialogElement) { this.setAttribute("open", ""); };
});
afterAll(() => {
  root.unmount();
  vi.unstubAllGlobals();
});

describe("KeyboardShortcutsModal single-key switch", () => {
  it("turns N, / and ? off and on, and says so on the switch", () => {
    flushSync(() => root.render(createElement(KeyboardShortcutsModal, { open: true, onClose: () => {} })));
    const toggle = container.querySelector<HTMLElement>('[data-single-key-shortcuts] [role="switch"]')!;
    expect(document.getElementById(toggle.getAttribute("aria-labelledby")!)?.textContent).toBe(t("shortcuts.singleKey"));
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    flushSync(() => toggle.click());
    expect(toggle.getAttribute("aria-checked")).toBe("false");
    expect(stored.get("seira-single-key-shortcuts")).toBe("off");
    expect(readSingleKeyShortcuts()).toBe(false);
    flushSync(() => toggle.click());
    expect(toggle.getAttribute("aria-checked")).toBe("true");
    expect(stored.has("seira-single-key-shortcuts")).toBe(false);
  });

  it("lists Panel's N, / and arrow keys", () => {
    flushSync(() => root.render(createElement(KeyboardShortcutsModal, { open: true, onClose: () => {} })));
    const text = container.textContent ?? "";
    expect(text).toContain(t("shortcuts.panel-new-thread"));
    expect(text).toContain(t("shortcuts.panel-search"));
    expect(text).toContain(t("shortcuts.panel-list-move"));
  });
});
