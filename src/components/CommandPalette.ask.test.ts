// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fullContext } from "@/components/settings/settings-index";
import { fullFacts, makeBot, makeRoom } from "@/testing/palette-fixtures";

const fixture = vi.hoisted(() => ({
  dispatch: vi.fn(),
  view: "chat",
  skills: [{ name: "weekly-report", description: "Write the weekly report", enabled: true }, { name: "off-skill", description: "", enabled: false }],
  api: vi.fn(),
}));

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  fixture.api.mockImplementation(async (path: string) => (path.includes("/skills") ? { skills: fixture.skills } : path.startsWith("/api/whiteboards") ? { whiteboards: [] } : { hits: [] }));
  return {
    ...original,
    api: fixture.api,
    useStore: () => ({
      state: {
        ...original.initialState,
        activeView: fixture.view,
        selectedId: "meti",
        bots: [{ ...makeBot("meti", "Meti", [{ threadId: "meti-main", title: "Quarterly plan" }]), yourAccess: "edit" }, makeBot("atlas", "Atlas")],
        groups: [makeRoom("launch", "Launch")],
      },
      dispatch: fixture.dispatch,
    }),
  };
});
vi.mock("@/lib/cloud-guest", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cloud-guest")>()),
  useCanWriteIn: (_threadId: string, level?: string) => level !== "view",
}));
vi.mock("@/state/api", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/state/api")>()), api: vi.fn(async () => ({ whiteboards: [] })) }));
vi.mock("@/lib/interface-mode", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/interface-mode")>()), useAdvancedMode: () => true }));
vi.mock("@/lib/palette-facts", () => ({ usePaletteFacts: () => fullFacts({ settings: fullContext({ advanced: true, desktop: true }) }) }));

import { CommandPalette, openCommandPalette } from "./CommandPalette";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let root: Root;
let host: HTMLDivElement;
const render = () => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  flushSync(() => root.render(createElement(CommandPalette)));
  flushSync(() => openCommandPalette());
};
beforeEach(() => {
  localStorage.clear();
  fixture.view = "chat";
  render();
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  vi.clearAllMocks();
});

const input = () => document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
function type(value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  flushSync(() => {
    setter.call(input(), value);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const press = (key: string, repeat = false) => flushSync(() => input().dispatchEvent(new KeyboardEvent("keydown", { key, repeat, bubbles: true, cancelable: true })));
const rowIds = () => [...document.querySelectorAll("[data-palette-row]")].map((row) => row.getAttribute("data-palette-row")!);

const sends = () => fixture.dispatch.mock.calls.filter(([action]) => (action as { type: string }).type === "send" || (action as { type: string }).type === "newTask");
const askRow = () => document.querySelector<HTMLButtonElement>("[data-palette-ask]");
const created = (threadId: string) => {
  const action = fixture.dispatch.mock.calls.find(([one]) => (one as { type: string }).type === "newTask")![0] as { type: string; botId: string; onCreated: (threadId?: string) => void };
  action.onCreated(threadId);
  return action;
};

describe("the Ask row", () => {
  it("is the last row whenever there is text, except after /, and is never picked by itself", () => {
    type("quarter");
    expect(askRow()?.textContent).toContain("Ask Meti");
    expect(askRow()?.textContent).toContain("“quarter”");
    expect(document.querySelector('[role="listbox"]')!.lastElementChild).toBe(askRow());
    expect(askRow()!.getAttribute("aria-selected")).toBe("false");
    type("/weekly");
    expect(askRow()).toBeNull();
    type("");
    expect(askRow()).toBeNull();
  });

  it("sends nothing without an explicit pick: Enter, ↑ from the first row, and hover then Enter", () => {
    type("zzzzqqqq");
    expect(document.querySelector('[role="dialog"] [role="status"]')!.textContent).toBe("Nothing matches. Tab or ↓ picks it, then Enter sends it.");
    press("Enter");
    press("ArrowUp");
    press("Enter");
    flushSync(() => askRow()!.dispatchEvent(new MouseEvent("mousemove", { bubbles: true })));
    press("Enter");
    type("quarter");
    press("ArrowUp");
    expect(askRow()!.getAttribute("aria-selected")).toBe("false");
    expect(sends()).toEqual([]);
  });

  it("Tab, then Enter, starts a new thread with the open bot and sends the text without its prefix", () => {
    type("?where is billing");
    press("Tab");
    expect(askRow()!.getAttribute("aria-selected")).toBe("true");
    press("Enter");
    expect(created("meti-new")).toMatchObject({ type: "newTask", botId: "meti" });
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "send", botId: "meti", threadId: "meti-new", text: "where is billing" }));
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });

  it("↓ from the last row picks it, and a click sends", () => {
    type("zzzzqqqq");
    press("ArrowDown");
    expect(askRow()!.getAttribute("aria-selected")).toBe("true");
    press("ArrowDown");
    expect(askRow()!.getAttribute("aria-selected")).toBe("false");
    expect(sends()).toEqual([]);
    flushSync(() => askRow()!.click());
    created("meti-2");
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "send", botId: "meti", text: "zzzzqqqq" }));
  });

  it("with no bot open, lists the bots first with the last one asked picked", () => {
    localStorage.setItem("palette.lastAsked", "atlas");
    fixture.view = "board";
    flushSync(() => root.unmount());
    host.remove();
    render();
    type("plan the week");
    expect(askRow()!.textContent).toContain("Ask a bot…");
    press("Tab");
    press("Enter");
    expect(sends()).toEqual([]);
    expect(rowIds()).toEqual(["ask:meti", "ask:atlas"]);
    expect(document.querySelector('[data-palette-row="ask:atlas"]')!.getAttribute("aria-selected")).toBe("true");
    press("Enter");
    expect(created("atlas-new")).toMatchObject({ type: "newTask", botId: "atlas" });
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "send", botId: "atlas", threadId: "atlas-new", text: "plan the week" }));
    expect(localStorage.getItem("palette.lastAsked")).toBe("atlas");
  });

  it("a held Enter opens the bot list and sends nothing", () => {
    fixture.view = "board";
    flushSync(() => root.unmount());
    host.remove();
    render();
    type("plan the week");
    press("Tab");
    press("Enter");
    press("Enter", true);
    press("Enter", true);
    expect(rowIds()).toEqual(["ask:meti", "ask:atlas"]);
    expect(sends()).toEqual([]);
    press("Enter");
    expect(created("meti-held")).toMatchObject({ type: "newTask", botId: "meti" });
  });

  it("a held Enter on the picked Ask row sends nothing", () => {
    type("where is billing");
    press("Tab");
    press("Enter", true);
    expect(sends()).toEqual([]);
  });

  it("Esc in the bot list goes back to the results without sending", () => {
    fixture.view = "board";
    flushSync(() => root.unmount());
    host.remove();
    render();
    type("plan the week");
    press("Tab");
    press("Enter");
    flushSync(() => document.querySelector('[role="dialog"]')!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(askRow()).not.toBeNull();
    expect(sends()).toEqual([]);
  });
});
