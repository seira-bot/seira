// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Bot, Group } from "@/state/store";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn() }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: vi.fn(async () => ({ hits: [] })),
    useStore: () => ({ state: { ...original.initialState, bots: [bot], groups: [room] }, dispatch: fixture.dispatch }),
  };
});

vi.mock("@/lib/palette-facts", async () => {
  const { fullFacts } = await import("@/testing/palette-fixtures");
  return { usePaletteFacts: () => fullFacts() };
});

import { CommandPalette, openCommandPalette } from "./CommandPalette";

const bot: Bot = {
  id: "bot-a", threadId: "thread-a", name: "Atlas", title: "Research", description: "",
  color: "blue", notifications: false, unread: false, busy: false, messages: [], section: "",
  modelSelection: { instanceId: "claude", model: "fake" },
};
const room = { id: "room-a", name: "Launch", memberIds: [bot.id] } as unknown as Group;

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root.render(createElement(CommandPalette)));
  flushSync(() => openCommandPalette());
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
});

const press = (key: string) => flushSync(() => document.querySelector("input")!.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));

describe("the command palette look", () => {
  it("is a 560px dialog with a 52px input row and a footer of three key hints and the prefixes", () => {
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.className).toContain("max-w-[560px]");
    expect(document.querySelector("input")!.parentElement!.className).toContain("h-[52px]");
    const foot = document.querySelector("[data-palette-foot]")!;
    expect([...foot.querySelectorAll("kbd")].map((key) => key.textContent)).toEqual(["↑↓", "↵", "esc", ">", "@", "#", "?"]);
    expect(foot.textContent).toContain("move");
    expect(foot.textContent).toContain("open");
    expect(foot.textContent).toContain("close");
  });

  it("marks the active row ink/6% and moves it with the arrow keys, then opens it with Enter", () => {
    const rows = () => [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')];
    expect(rows()[0]!.className).toContain("bg-ink/[0.06]");
    expect(rows()[1]!.className).not.toContain("bg-ink/[0.06]");
    press("ArrowDown");
    expect(rows()[1]!.className).toContain("bg-ink/[0.06]");
    press("ArrowDown");
    press("Enter");
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "showBoard" });
  });

  it("puts focus back on the control that opened it when it closes", () => {
    flushSync(() => root.unmount());
    root = createRoot(host);
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    flushSync(() => root.render(createElement(CommandPalette)));
    flushSync(() => openCommandPalette());
    expect(document.activeElement).toBe(document.querySelector("input"));
    press("Escape");
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });

  it("reads its input in the direction of what is typed", () => {
    expect(document.querySelector("input")!.getAttribute("dir")).toBe("auto");
  });

  it("closes on Escape", () => {
    press("Escape");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});

describe("the command palette on a phone", () => {
  const classes = (element: Element) => element.className.split(/\s+/);

  it("fills the screen below the md breakpoint and keeps the 560px dialog above it", () => {
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(classes(dialog)).toEqual(expect.arrayContaining(["max-w-[560px]", "max-h-[min(520px,70vh)]", "max-md:h-full", "max-md:max-h-none", "max-md:max-w-none", "max-md:rounded-none"]));
    expect(classes(dialog.parentElement!)).toEqual(expect.arrayContaining(["p-6", "pt-[14vh]", "max-md:p-0", "max-md:h-[var(--visible-height,100dvh)]", "max-md:top-[var(--visible-top,0px)]"]));
  });

  it("makes every row at least 44px tall hides the key-hint footer and wraps the prefix chips", () => {
    const rows = [...document.querySelectorAll("[data-palette-row]")];
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) expect(classes(row)).toEqual(expect.arrayContaining(["min-h-10", "max-md:min-h-11"]));
    expect(classes(document.querySelector("[data-palette-foot]")!)).toContain("max-md:hidden");
    expect(classes(document.querySelector("[data-palette-chips]")!)).toEqual(expect.arrayContaining(["flex-wrap", "md:hidden"]));
  });

  it("sizes the sheet to the part of the page that the on-screen keyboard leaves visible", async () => {
    flushSync(() => root.unmount());
    const viewport = Object.assign(new EventTarget(), { height: 740, offsetTop: 0 });
    vi.stubGlobal("visualViewport", viewport);
    try {
      root = createRoot(host);
      flushSync(() => root.render(createElement(CommandPalette)));
      flushSync(() => openCommandPalette());
      const sheet = () => document.querySelector<HTMLElement>('[role="dialog"]')!.parentElement!;
      // The hook reads the viewport in an effect and renders again; on a busy CI runner that can take more than one tick.
      await vi.waitFor(() => expect(sheet().style.getPropertyValue("--visible-height")).toBe("740px"));
      viewport.height = 400;
      viewport.offsetTop = 30;
      flushSync(() => viewport.dispatchEvent(new Event("resize")));
      expect(sheet().style.getPropertyValue("--visible-height")).toBe("400px");
      expect(sheet().style.getPropertyValue("--visible-top")).toBe("30px");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
