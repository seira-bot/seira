// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import cast from "../../../brand/mascot/cast/cast.json";
import { setLocale } from "@/lib/i18n";
import type { InterfaceMode } from "@/lib/interface-mode-core";
import { SettingsChatPreview } from "./SettingsChatPreview";

const fixture = vi.hoisted(() => ({
  mode: "simple" as InterfaceMode,
  setMode: vi.fn(),
  simpleOnly: false,
  narrow: false,
  client: false,
  team: true,
  admin: true,
  showThreads: true,
  colored: false,
  showToolCalls: undefined as boolean | undefined,
  pending: null as Promise<void> | null,
  fail: false,
  draws: [] as { id: string; face: string; disposed: boolean }[],
  dispatch: vi.fn(),
  api: vi.fn(),
}));

vi.mock("@/state/store", () => ({
  useStore: () => ({ state: { config: { features: { showToolCalls: fixture.showToolCalls } } }, dispatch: fixture.dispatch }),
  api: fixture.api,
}));
vi.mock("./settings-shell", () => ({ useSettingsShell: () => ({ ctx: { team: fixture.team, admin: fixture.admin, client: fixture.client } }) }));
vi.mock("@/lib/interface-mode-core", () => ({ useInterfaceMode: () => fixture.mode, setInterfaceMode: fixture.setMode }));
vi.mock("@/lib/simple-only", () => ({ get SIMPLE_ONLY() { return fixture.simpleOnly; } }));
vi.mock("@/lib/use-media-query", () => ({ PHONE_LAYOUT: "(max-width: 767.98px)", useMediaQuery: () => fixture.narrow }));
vi.mock("@/lib/thread-preferences", () => ({ useShowThreadsChoice: () => fixture.showThreads }));
vi.mock("@/lib/user-bubble-preference", () => ({ useColorUserBubbles: () => fixture.colored }));
vi.mock("../CarvedAvatar", () => ({
  CarvedAvatar: ({ state, animated }: { state: string; animated: boolean }) =>
    createElement("span", { "data-still": animated ? "moving" : state }),
}));
vi.mock("../seira-character/kit", () => ({
  loadSeiraKit: async () => ({
    bases: {}, stickers: {},
    createBot: async (_el: HTMLCanvasElement, preset: { id: string }, options: { manual: boolean; reduced: boolean }) => {
      expect(preset).toEqual(cast.find((item) => item.id === preset.id));
      expect(options).toMatchObject({ manual: true, reduced: true });
      const draw = { id: preset.id, face: "", disposed: false };
      fixture.draws.push(draw);
      if (fixture.pending) await fixture.pending;
      return {
        express: (face: string) => { draw.face = face; },
        tick: () => { if (fixture.fail) throw new Error("Cannot draw the frame"); },
        destroy: () => { draw.disposed = true; },
      };
    },
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement;
let root: Root;
const render = () => act(() => root.render(createElement(SettingsChatPreview)));
const find = (selector: string) => document.querySelector<HTMLElement>(selector)!;
const dialog = () => find("[data-chat-preview]");
const trigger = () => find("[data-settings-chat-preview]");
const picker = () => dialog().querySelector<HTMLSelectElement>("[data-preview-mode]")!;
const preview = (mode: InterfaceMode) => act(() => {
  const control = picker();
  control.focus();
  control.value = mode;
  control.dispatchEvent(new Event("change", { bubbles: true }));
});
const click = async (selector: string) => {
  act(() => {
    const target = find(selector);
    target.focus();
    target.click();
  });
  await act(async () => { await vi.dynamicImportSettled(); });
};
const press = (key: string, shiftKey = false) => act(() => {
  document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, shiftKey, bubbles: true, cancelable: true }));
});

beforeEach(() => {
  fixture.mode = "simple";
  fixture.simpleOnly = false;
  fixture.narrow = false;
  fixture.client = false;
  fixture.team = true;
  fixture.admin = true;
  fixture.showThreads = true;
  fixture.showToolCalls = undefined;
  fixture.colored = false;
  fixture.draws.length = 0;
  fixture.pending = null;
  fixture.fail = false;
  setLocale("en");
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  expect(fixture.setMode).not.toHaveBeenCalled();
  expect(fixture.dispatch).not.toHaveBeenCalled();
  expect(fixture.api).not.toHaveBeenCalled();
  expect(fixture.draws.every((draw) => draw.disposed)).toBe(true);
});

describe("the Settings chat preview", () => {
  it("compares layouts for the same conversation without saving a view", async () => {
    fixture.mode = "panel";
    render();
    await click("[data-settings-chat-preview]");
    expect(picker().getAttribute("aria-label")).toBe("View");
    expect(picker().value).toBe("panel");
    expect(find("[data-preview-threads]").dataset.previewThreads).toBe("column");
    await click("[data-preview-bot=milo]");
    await click("[data-preview-thread=release]");
    await click("[data-preview-reply]");
    preview("simple");
    expect(document.activeElement).toBe(picker());
    expect(dialog().dataset.chatPreview).toBe("simple");
    expect(dialog().querySelector("[data-preview-threads]")).toBeNull();
    expect(find("[data-preview-bot=milo]").getAttribute("aria-pressed")).toBe("true");
    expect(find("[role=log]").textContent).toContain("Preview your chat layout in Settings.");
    preview("advanced");
    expect(dialog().getAttribute("aria-label")).toBe("Advanced · Chat preview");
    expect(find("[data-preview-threads]").dataset.previewThreads).toBe("inline");
    expect(find("[data-preview-thread=release]").getAttribute("aria-pressed")).toBe("true");
    expect(trigger().textContent).toContain("Try Panel chat");
    press("Escape");
    expect(document.activeElement).toBe(trigger());
    await click("[data-settings-chat-preview]");
    expect(picker().value).toBe("panel");
    expect(dialog().getAttribute("aria-label")).toBe("Panel · Chat preview");
    expect(find("[data-preview-bot=iris]").getAttribute("aria-pressed")).toBe("true");
    expect(find("[data-preview-reply]").textContent).toBe("Draft a reminder");
  });

  it("hides the layout selector when only Simple is available", async () => {
    fixture.simpleOnly = true;
    render();
    await click("[data-settings-chat-preview]");
    expect(picker()).toBeNull();
    expect(dialog().dataset.chatPreview).toBe("simple");
  });

  it("shows three cast members and keeps each sample reply local to its thread", async () => {
    render();
    expect(trigger().textContent).toContain("Try Simple chat");
    await click("[data-settings-chat-preview]");
    expect(dialog().getAttribute("aria-label")).toBe("Simple · Chat preview");
    expect(dialog().querySelector("[data-preview-threads]")).toBeNull();
    expect([...dialog().querySelectorAll("[data-preview-bot]")].map((button) => button.textContent)).toEqual(["Iris", "Milo", "Kiri"]);
    await vi.waitFor(() => expect(fixture.draws.map((draw) => draw.id).sort()).toEqual(["iris", "iris", "iris", "kiri", "milo"]));
    for (const [id, model] of [["iris", "Claude · Sonnet"], ["milo", "Codex · GPT-5"], ["kiri", "Gemini · Flash"]]) {
      const tile = `[data-preview-bot=${id}]`;
      await click(tile);
      expect(find(tile).getAttribute("aria-pressed")).toBe("true");
      expect(find("[data-preview-model]").textContent).toBe(model);
      expect(find("[data-preview-model] img").dataset.brandMark).toBe(model.split(" ")[0].toLowerCase());
      expect(find("[role=log] [data-character]").dataset.character).toBe(id);
      expect(dialog().querySelectorAll("[data-expression=happy]")).toHaveLength(0);
      await click("[data-preview-reply]");
      expect(dialog().querySelectorAll(`[data-character=${id}][data-expression=happy]`)).toHaveLength(2);
      expect(fixture.draws.filter((draw) => !draw.disposed && draw.id === id && draw.face === "happy")).toHaveLength(2);
      expect(document.activeElement).toBe(find("[data-preview-reply]"));
    }
    await click("[data-preview-bot=iris]");
    expect(find("[data-preview-reply]").textContent).toBe("Reset example");
    await click("[data-preview-reply]");
    expect(find("[data-preview-reply]").textContent).toBe("Draft a reminder");
    expect(dialog().querySelectorAll("[data-expression=happy]")).toHaveLength(0);
  });

  it("discards late renders when a user switches bots and applies the latest expression", async () => {
    render();
    await click("[data-settings-chat-preview]");
    const hold = Promise.withResolvers<void>();
    fixture.pending = hold.promise;
    await click("[data-preview-bot=milo]");
    await click("[data-preview-bot=kiri]");
    await click("[data-preview-reply]");
    await act(async () => { hold.resolve(); await hold.promise; });
    const live = () => fixture.draws.filter((draw) => !draw.disposed);
    expect(live().filter((draw) => draw.id === "milo")).toHaveLength(1);
    expect(live().filter((draw) => draw.face === "happy").map((draw) => draw.id)).toEqual(["kiri", "kiri"]);
    await click("[data-preview-reply]");
    expect(live().map((draw) => draw.face)).toEqual(Array(5).fill("calm"));
  });

  it("uses a still cast avatar if a frame fails and retries on a new bot", async () => {
    fixture.fail = true;
    render();
    await click("[data-settings-chat-preview]");
    expect(dialog().querySelectorAll("[data-still=idle]")).toHaveLength(5);
    expect(fixture.draws.every((draw) => draw.disposed)).toBe(true);
    await click("[data-preview-reply]");
    expect(dialog().querySelectorAll("[data-still=happy]")).toHaveLength(2);
    fixture.fail = false;
    await click("[data-preview-bot=kiri]");
    expect(find("[role=log] [data-character=kiri] canvas").dataset.ready).toBe("true");
  });

  it("keeps a selected Panel thread and reply when the window narrows", async () => {
    fixture.mode = "panel";
    render();
    await click("[data-settings-chat-preview]");
    await click("[data-preview-bot=milo]");
    await click("[data-preview-thread=release]");
    await click("[data-preview-reply]");
    expect(find("[data-preview-threads]").dataset.previewThreads).toBe("column");
    find("[data-preview-thread=release]").focus();
    fixture.narrow = true;
    render();
    expect(find("[data-preview-threads]").dataset.previewThreads).toBe("compact");
    expect(document.activeElement).toBe(find("[data-preview-thread=release]"));
    expect(find("[data-preview-thread=release]").getAttribute("aria-pressed")).toBe("true");
    expect(find("[role=log]").textContent).toContain("Preview your chat layout in Settings.");
    await click("[data-preview-thread=issues]");
    expect(find("[data-preview-reply]").textContent).toBe("Draft a checklist");
    await click("[data-preview-thread=release]");
    expect(find("[data-preview-reply]").textContent).toBe("Reset example");
  });

  it("shows each sample provider on a personal paired device", async () => {
    fixture.client = true;
    fixture.team = false;
    render();
    await click("[data-settings-chat-preview]");
    for (const [id, brand] of [["iris", "claude"], ["milo", "codex"], ["kiri", "gemini"]]) {
      await click(`[data-preview-bot=${id}]`);
      expect(find("[data-preview-model] img").dataset.brandMark).toBe(brand);
    }
  });

  it("keeps the team label for paired team members", async () => {
    fixture.client = true;
    fixture.admin = false;
    render();
    await click("[data-settings-chat-preview]");
    expect(find("[data-preview-model]").textContent).toBe("Managed by your team");
    expect(find("[data-preview-model] img")).toBeNull();
  });

  it("respects the user's display options and the team's model access", async () => {
    fixture.mode = "advanced";
    fixture.admin = false;
    fixture.colored = true;
    render();
    await click("[data-settings-chat-preview]");
    expect(find("[data-preview-threads]").dataset.previewThreads).toBe("inline");
    expect(find("[data-preview-model]").textContent).toBe("Managed by your team");
    expect(find(".user-bubble-colored")).toBeTruthy();
    expect(find("[role=log]").textContent).toContain("Calendar · 2 events");
    fixture.showThreads = false;
    fixture.showToolCalls = false;
    render();
    expect(find("[data-preview-threads]").dataset.previewThreads).toBe("header");
    const character = find("[data-preview-model]").parentElement!.querySelector("canvas");
    await click("[data-preview-thread=feedback]");
    expect(document.activeElement).toBe(find("[data-preview-thread=feedback]"));
    expect(find("[data-preview-model]").parentElement!.querySelector("canvas")).toBe(character);
    expect(find("[role=log]").textContent).not.toContain("Calendar · 2 events");
  });

  it("traps Tab, returns focus on Escape and opens a fresh example next time", async () => {
    render();
    await click("[data-settings-chat-preview]");
    await click("[data-preview-bot=kiri]");
    const buttons = dialog().querySelectorAll("button");
    picker().focus();
    press("Tab", true);
    expect(document.activeElement).toBe(buttons[buttons.length - 1]);
    press("Tab");
    expect(document.activeElement).toBe(picker());
    press("Escape");
    expect(dialog()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    await click("[data-settings-chat-preview]");
    expect(find("[data-preview-bot=iris]").getAttribute("aria-pressed")).toBe("true");
  });
});
