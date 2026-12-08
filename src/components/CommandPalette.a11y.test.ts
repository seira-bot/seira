// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fullContext } from "@/components/settings/settings-index";
import { fullFacts, makeBot, makeRoom } from "@/testing/palette-fixtures";

const fixture = vi.hoisted(() => ({
  dispatch: vi.fn(),
  advanced: true,
  bots: [] as unknown[],
  groups: [] as unknown[],
  hits: [] as unknown[],
}));

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: vi.fn(async () => ({ hits: fixture.hits })),
    useStore: () => ({ state: { ...original.initialState, bots: fixture.bots, groups: fixture.groups }, dispatch: fixture.dispatch }),
  };
});
vi.mock("@/lib/interface-mode", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/interface-mode")>()), useAdvancedMode: () => fixture.advanced }));
vi.mock("@/lib/palette-facts", () => ({
  usePaletteFacts: () => fullFacts({ settings: fullContext({ advanced: fixture.advanced }) }),
}));

import { CommandPalette, openCommandPalette } from "./CommandPalette";

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  localStorage.clear();
  fixture.advanced = true;
  fixture.bots = [makeBot("meti", "Meti"), makeBot("atlas", "Atlas", [{ threadId: "t1", title: "Export notes", updatedAt: 5 }])];
  fixture.groups = [makeRoom("launch", "Launch")];
  fixture.hits = [];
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

const input = () => document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
const listbox = () => document.querySelector('[role="listbox"]');
const options = () => [...document.querySelectorAll<HTMLElement>('[role="option"]')];
const selectedOptions = () => options().filter((option) => option.getAttribute("aria-selected") === "true");

function type(value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  flushSync(() => {
    setter.call(input(), value);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const press = (key: string) => flushSync(() => input().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));

describe("the command palette for a screen reader", () => {
  it("is a combobox that owns a named listbox of options", () => {
    expect(input().getAttribute("role")).toBe("combobox");
    expect(input().getAttribute("aria-autocomplete")).toBe("list");
    expect(input().getAttribute("aria-expanded")).toBe("true");
    expect(listbox()).not.toBeNull();
    expect(input().getAttribute("aria-controls")).toBe(listbox()!.id);
    expect(listbox()!.getAttribute("aria-label")).toBe("Results");
    expect(options().length).toBe(document.querySelectorAll("[data-palette-row]").length);
    expect(options().length).toBeGreaterThan(2);
    expect(new Set(options().map((option) => option.id)).size).toBe(options().length);
    for (const option of options()) {
      expect(option.id).toMatch(/^[A-Za-z0-9_-]+$/);
      expect(option.getAttribute("tabindex")).toBe("-1");
      expect(listbox()!.contains(option)).toBe(true);
    }
  });

  it("moves aria-activedescendant with the arrow keys and wraps at both ends", () => {
    const all = options();
    expect(input().getAttribute("aria-activedescendant")).toBe(all[0]!.id);
    expect(selectedOptions()).toEqual([all[0]]);
    press("ArrowDown");
    expect(input().getAttribute("aria-activedescendant")).toBe(all[1]!.id);
    expect(selectedOptions()).toEqual([all[1]]);
    press("ArrowUp");
    press("ArrowUp");
    expect(input().getAttribute("aria-activedescendant")).toBe(all.at(-1)!.id);
    expect(selectedOptions()).toEqual([all.at(-1)]);
    press("ArrowDown");
    expect(input().getAttribute("aria-activedescendant")).toBe(all[0]!.id);
    expect(document.activeElement).toBe(input());
  });

  it("names each option with its label and its section", () => {
    type("kanban");
    const board = document.querySelector<HTMLElement>('[data-palette-row="place:sidebar.board"]')!;
    expect(board.getAttribute("role")).toBe("option");
    expect(board.getAttribute("aria-label")).toBe("Board, Go to");
    type("meti");
    expect(document.querySelector('[data-palette-row="bot:meti"]')!.getAttribute("aria-label")).toBe("Meti, Bots & people");
    type("launch");
    expect(document.querySelector('[data-palette-row="room:launch"]')!.getAttribute("aria-label")).toBe("Launch, Threads & group chats");
  });

  it("drops the active descendant and the listbox when nothing matches", () => {
    type("zzzzqqqq");
    expect(listbox()).toBeNull();
    expect(input().getAttribute("aria-expanded")).toBe("false");
    expect(input().hasAttribute("aria-activedescendant")).toBe(false);
    expect(input().hasAttribute("aria-controls")).toBe(false);
  });

  it("announces the steps view and takes the options away while it shows", () => {
    fixture.advanced = false;
    flushSync(() => root.render(createElement(CommandPalette)));
    type("model");
    press("Enter");
    const steps = document.querySelector("[data-palette-steps]")!;
    expect(steps.getAttribute("role")).toBe("status");
    expect(listbox()).toBeNull();
    expect(input().getAttribute("aria-expanded")).toBe("false");
    expect(input().hasAttribute("aria-activedescendant")).toBe(false);
  });

  it("announces the search for messages in a status region", async () => {
    type("export");
    const status = document.querySelector('[role="dialog"] [role="status"]')!;
    await vi.waitFor(() => expect(status.textContent).toBe("Searching messages…"));
    await vi.waitFor(() => expect(status.textContent).toBe(""), { timeout: 2000 });
  });

  it("puts focus back on the opener when it closes with Esc", () => {
    flushSync(() => root.unmount());
    root = createRoot(host);
    const opener = document.createElement("button");
    document.body.append(opener);
    opener.focus();
    flushSync(() => root.render(createElement(CommandPalette)));
    flushSync(() => openCommandPalette());
    expect(document.activeElement).toBe(input());
    press("Escape");
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(opener);
    opener.remove();
  });
});
