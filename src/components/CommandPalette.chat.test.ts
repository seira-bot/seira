// @vitest-environment happy-dom
import { act, createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fullContext } from "@/components/settings/settings-index";
import { fullFacts, makeBot } from "@/testing/palette-fixtures";

const fixture = vi.hoisted(() => ({
  dispatch: vi.fn(),
  access: "edit",
  threaded: true,
  messages: true,
  view: "chat",
  write: true as boolean | null,
}));

vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return {
    ...original,
    api: vi.fn(async () => ({ hits: [] })),
    useStore: () => ({
      state: {
        ...original.initialState,
        activeView: fixture.view,
        selectedId: "meti",
        instances: [{ instanceId: "claude", models: { options: [{ id: "fake", label: "Claude Fake" }] } }],
        bots: [{
          ...makeBot("meti", "Meti", fixture.threaded ? [{ threadId: "meti-main", title: "Ctrl+K analysis" }] : []),
          yourAccess: fixture.access,
          messages: fixture.messages ? [{ id: "m1", role: "user", text: "hi" }] : [],
        }],
        groups: [],
      },
      dispatch: fixture.dispatch,
    }),
  };
});
vi.mock("@/lib/cloud-guest", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/cloud-guest")>()),
  useCanWriteIn: (_threadId: string, level?: string) => (level === "view" ? false : fixture.write),
}));
vi.mock("@/lib/interface-mode", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/lib/interface-mode")>()), useAdvancedMode: () => true }));
vi.mock("@/lib/palette-facts", () => ({ usePaletteFacts: () => fullFacts({ settings: fullContext({ advanced: true, desktop: true }) }) }));

import { clearToast, getPowerToast } from "@/lib/power";
import { usePageRequest } from "@/lib/page-requests";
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
  Object.assign(fixture, { access: "edit", threaded: true, messages: true, view: "chat", write: true });
  render();
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  clearToast();
  vi.clearAllMocks();
});

const input = () => document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
const dialog = () => document.querySelector('[role="dialog"]');
function type(value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  flushSync(() => {
    setter.call(input(), value);
    input().dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const press = (key: string) => flushSync(() => input().dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true })));
const rowIds = () => [...document.querySelectorAll("[data-palette-row]")].map((row) => row.getAttribute("data-palette-row"));
const row = (id: string) => document.querySelector(`[data-palette-row="${id}"]`);
const heads = () => [...document.querySelectorAll("[data-palette-section]")].map((head) => head.textContent);
const reopen = () => {
  flushSync(() => root.unmount());
  host.remove();
  render();
};

describe("This chat in the empty palette", () => {
  it("comes first, then Suggested, with at most four rows, and lists no bots", () => {
    expect(heads()).toEqual(["This chat · Meti", "Suggested"]);
    const ids = rowIds();
    expect(ids.slice(0, 4)).toEqual(["action:chat-model", "action:chat-fresh", "action:chat-screen", "action:chat-settings"]);
    expect(ids.slice(4)).toEqual(["action:new-thread", "action:new-todo", "place:sidebar.inbox", "place:sidebar.board", "action:switch-theme"]);
    expect(ids.some((id) => id!.startsWith("bot:"))).toBe(false);
  });

  it("shows the current model on the Change model row", () => {
    expect(row("action:chat-model")!.querySelector("[data-palette-value]")!.textContent).toBe("Claude Fake");
  });

  it("shows what is open in the search box", () => {
    expect(document.querySelector("[data-palette-scope]")!.textContent).toBe("Meti · Ctrl+K analysis");
  });

  it("shows only the bot name when the thread has no saved title", () => {
    fixture.threaded = false;
    reopen();
    expect(document.querySelector("[data-palette-scope]")!.textContent).toBe("Meti");
    type("archive");
    expect(row("action:chat-archive")).toBeNull();
  });
});

describe("the rows of This chat", () => {
  it("opens the model settings for Change model, in place of the page row", () => {
    type("change model");
    expect(rowIds()[0]).toBe("action:chat-model");
    expect(row("place:chat.model")).toBeNull();
    press("Enter");
    expect(fixture.dispatch).toHaveBeenCalledWith(expect.objectContaining({ type: "toggleSettings", open: true, section: "model" }));
    expect(dialog()).toBeNull();
  });

  it("closes the palette on Archive thread, shows Archived with Undo, and Undo puts the thread back", () => {
    type("archive");
    expect(heads()[0]).toBe("This chat · Meti");
    expect(rowIds()[0]).toBe("action:chat-archive");
    press("Enter");
    expect(dialog()).toBeNull();
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "updateTask", botId: "meti", threadId: "meti-main", patch: { archivedAt: expect.any(Number) } });
    const toast = getPowerToast()!;
    expect(toast.text).toBe("Archived “Ctrl+K analysis”");
    toast.actions[0]!.run();
    expect(fixture.dispatch).toHaveBeenLastCalledWith({ type: "updateTask", botId: "meti", threadId: "meti-main", patch: { archivedAt: null } });
    expect(getPowerToast()).toBeNull();
  });

  it("puts Start fresh in place of the page row, and only when the chat has something to clear", () => {
    type("start fresh");
    expect(rowIds()[0]).toBe("action:chat-fresh");
    expect(row("place:chat.start-fresh")).toBeNull();
    fixture.messages = false;
    reopen();
    type("start fresh");
    expect(row("action:chat-fresh")).toBeNull();
    expect(row("place:chat.start-fresh")).not.toBeNull();
  });

  it("pins the thread", () => {
    type("pin");
    expect(rowIds()[0]).toBe("action:chat-pin");
    press("Enter");
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "updateTask", botId: "meti", threadId: "meti-main", patch: { pinned: true } });
  });

  it("shows Rename thread only while the header listens, and asks the header", async () => {
    type("rename");
    expect(row("action:chat-rename")).toBeNull();
    const heard = vi.fn();
    const Header = () => { usePageRequest("rename-thread", heard); return null; };
    const header = createRoot(document.body.appendChild(document.createElement("div")));
    await act(async () => header.render(createElement(Header)));
    reopen();
    type("rename");
    expect(row("action:chat-rename")).not.toBeNull();
    press("Enter");
    expect(heard).toHaveBeenCalledTimes(1);
    await act(async () => header.unmount());
  });
});

describe("a view-only bot", () => {
  it("shows no New thread, Start fresh or Change model row, and keeps Copy link, screen and memory", () => {
    fixture.access = "view";
    reopen();
    expect(rowIds()).not.toContain("action:new-thread");
    for (const [query, id] of [["new thread", "action:new-thread"], ["start fresh", "action:chat-fresh"], ["change model", "action:chat-model"], ["rename", "action:chat-rename"], ["pin", "action:chat-pin"], ["archive", "action:chat-archive"]] as const) {
      type(query);
      expect(row(id), id).toBeNull();
    }
    type("copy link");
    expect(row("action:chat-link")).not.toBeNull();
    type("screen");
    expect(row("action:chat-screen")).not.toBeNull();
    type("remembers");
    expect(row("action:chat-memory")).not.toBeNull();
  });
});

describe("a thread that the chat controls cannot write to", () => {
  const changes = [["start fresh", "action:chat-fresh"], ["change model", "action:chat-model"], ["rename", "action:chat-rename"], ["pin", "action:chat-pin"], ["archive", "action:chat-archive"]] as const;

  it.each([["a guest's thread that was not opened to them", false], ["a thread whose access is not known yet", null]] as const)("shows no row that changes %s, and keeps screen and memory", (_name, write) => {
    fixture.write = write;
    reopen();
    for (const [query, id] of changes) {
      type(query);
      expect(row(id), id).toBeNull();
    }
    type("screen");
    expect(row("action:chat-screen")).not.toBeNull();
    type("remembers");
    expect(row("action:chat-memory")).not.toBeNull();
  });

  it("shows those rows once the chat controls may write", () => {
    reopen();
    for (const [query, id] of changes.filter(([, id]) => id !== "action:chat-rename")) {
      type(query);
      expect(row(id), id).not.toBeNull();
    }
  });
});
