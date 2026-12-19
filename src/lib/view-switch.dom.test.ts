// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { readInterfaceMode, setInterfaceMode } from "./interface-mode-core";
import { clearToast, getPowerToast } from "./power";
import { switchView, VIEW_UNDO_MS } from "./view-switch";

const ctrlZ = (target: EventTarget = document.body) => {
  const event = new KeyboardEvent("keydown", { key: "z", code: "KeyZ", ctrlKey: true, bubbles: true, cancelable: true });
  target.dispatchEvent(event);
  return event;
};

beforeEach(() => {
  vi.useFakeTimers();
  setInterfaceMode("panel");
});
afterEach(() => {
  ctrlZ();
  clearToast();
  vi.useRealTimers();
  document.body.replaceChildren();
});

describe("switching the view", () => {
  it("says what changed, and Ctrl+Z outside a text box puts back the view from before", () => {
    switchView("simple");
    expect(readInterfaceMode()).toBe("simple");
    expect(getPowerToast()?.text).toBe("Switched to Simple view");
    expect(ctrlZ().defaultPrevented).toBe(true);
    expect(readInterfaceMode()).toBe("panel");
    expect(getPowerToast()?.text).toBe("Undone. Back to Panel view.");
  });

  it("leaves Ctrl+Z to the text in a text box, where the Undo button still works", () => {
    const box = document.body.appendChild(document.createElement("textarea"));
    switchView("advanced");
    expect(ctrlZ(box).defaultPrevented).toBe(false);
    expect(readInterfaceMode()).toBe("advanced");
    getPowerToast()!.actions[0]!.run();
    expect(readInterfaceMode()).toBe("panel");
  });

  it("undoes only once, and not after the Undo toast is gone", () => {
    switchView("simple");
    ctrlZ();
    ctrlZ();
    expect(readInterfaceMode()).toBe("panel");
    switchView("advanced");
    vi.advanceTimersByTime(VIEW_UNDO_MS);
    expect(getPowerToast()).toBeNull();
    expect(ctrlZ().defaultPrevented).toBe(false);
    expect(readInterfaceMode()).toBe("advanced");
  });

  it("undoes the last switch to the view from just before it", () => {
    switchView("simple");
    switchView("advanced");
    ctrlZ();
    expect(readInterfaceMode()).toBe("simple");
  });
});
