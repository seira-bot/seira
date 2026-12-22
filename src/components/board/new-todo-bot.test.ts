// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { isNewTodoKey } from "./new-todo-bot";

const press = (init: KeyboardEventInit) => new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init });

describe("isNewTodoKey", () => {
  it("accepts a plain N, also from the physical N key of a Russian layout", () => {
    expect(isNewTodoKey(press({ key: "n", code: "KeyN" }))).toBe(true);
    expect(isNewTodoKey(press({ key: "т", code: "KeyN" }))).toBe(true);
  });

  it("rejects other keys and any modifier", () => {
    expect(isNewTodoKey(press({ key: "ь", code: "KeyM" }))).toBe(false);
    expect(isNewTodoKey(press({ key: "т", code: "KeyN", ctrlKey: true }))).toBe(false);
    expect(isNewTodoKey(press({ key: "N", code: "KeyN", shiftKey: true }))).toBe(false);
  });

  it("stays quiet while single-key shortcuts are off", () => {
    vi.stubGlobal("localStorage", { getItem: (key: string) => (key === "seira-single-key-shortcuts" ? "off" : null) });
    try {
      expect(isNewTodoKey(press({ key: "n", code: "KeyN" }))).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
