// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { InterfaceMode } from "@/lib/interface-mode-core";

const stored = new Map<string, string>();
vi.stubGlobal("localStorage", { getItem: (key: string) => stored.get(key) ?? null, setItem: (key: string, value: string) => void stored.set(key, String(value)),
  removeItem: (key: string) => void stored.delete(key) });
const { setInterfaceMode } = await import("@/lib/interface-mode-core");
const { InterfaceModePicker } = await import("./InterfaceModePicker");

let host: HTMLDivElement;
let root: Root;
const radio = (mode: InterfaceMode) => host.querySelector<HTMLButtonElement>(`[data-settings-mode="${mode}"]`)!;
const press = (target: HTMLElement, key: string) => flushSync(() => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })); });

beforeEach(() => {
  stored.clear();
  setInterfaceMode("advanced");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root.render(createElement(InterfaceModePicker, { label: "View" })));
});

afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
});

describe("the view picker", () => {
  it("puts only the chosen mode in the tab order", () => {
    expect([radio("simple").tabIndex, radio("advanced").tabIndex, radio("panel").tabIndex]).toEqual([-1, 0, -1]);
  });

  it("moves the choice and the focus with the arrow keys, and wraps at the ends", () => {
    radio("advanced").focus();
    press(radio("advanced"), "ArrowRight");
    expect(radio("panel").getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radio("panel"));
    press(radio("panel"), "ArrowDown");
    expect(radio("simple").getAttribute("aria-checked")).toBe("true");
    expect(document.activeElement).toBe(radio("simple"));
    press(radio("simple"), "ArrowLeft");
    expect(radio("panel").getAttribute("aria-checked")).toBe("true");
    press(radio("panel"), "ArrowUp");
    expect(radio("advanced").getAttribute("aria-checked")).toBe("true");
    expect(stored.get("seira-advanced-mode")).toBe("1");
  });

  it("leaves other keys to the page", () => {
    press(radio("advanced"), "Enter");
    expect(radio("advanced").getAttribute("aria-checked")).toBe("true");
  });
});
