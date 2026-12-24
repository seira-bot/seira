// @vitest-environment happy-dom
import { readFileSync } from "node:fs";
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import en from "@/locales/en.json";
import { closeDocument, openDocument } from "@/lib/document-open";

const requests: { url: string; method: string }[] = [];
vi.mock("@/state/api", () => ({
  ApiError: class extends Error {},
  api: async (url: string, init?: RequestInit) => {
    requests.push({ url, method: init?.method ?? "GET" });
    const page = (id: string, title: string, updatedAt: number) => ({ id, title, updatedAt });
    if (url.startsWith("/api/documents?")) return { documents: [page("d1", "Brief", 2)] };
    if (url.startsWith("/api/sheets?")) return { sheets: [page("s1", "Prices", 3)] };
    if (url.startsWith("/api/whiteboards?")) return { whiteboards: [page("w1", "Plan", 1)] };
    return {};
  },
}));
const dispatched: { type: string; open?: boolean }[] = [];
const state = { settingsOpen: false, computerOpen: false, inspectorOpen: false, activityOpen: false } as Record<string, boolean>;
vi.mock("@/state/store-ref", () => ({ useOptionalStoreRef: () => ({ state: () => state, dispatch: (action: { type: string; open?: boolean }) => {
  dispatched.push(action);
  if (action.type === "toggleSettings") state.settingsOpen = action.open!;
} }) }));
const { PageBar } = await import("./PageBar");
const renamed = vi.fn(), closed = vi.fn();
vi.mock("../lazy-screens", () => ({
  DocumentPaneScreen: ({ documentId, threadId }: { documentId: string; threadId: string }) => createElement("div", { "data-page-pane": documentId },
    createElement(PageBar, { threadId, kind: "document", id: documentId, title: "Brief", seq: 7, saving: false, onRename: renamed, onClose: closed })),
  SheetPaneScreen: ({ sheetId }: { sheetId: string }) => createElement("div", { "data-page-pane": sheetId }, "the sheet"),
  WhiteboardPaneScreen: () => null,
}));
const { ChatNotices, PageSplit } = await import("./PageSplit");
const { closeSheet } = await import("@/lib/sheet-open");

let host: HTMLDivElement, root: Root, width = 1000;
const split = () => host.querySelector("[data-page-split]")?.getAttribute("data-page-split") ?? null;
const slot = () => host.querySelector<HTMLElement>("[data-page-pane-slot]")!;
const button = (name: string) => [...document.querySelectorAll<HTMLElement>("button, [role^=menuitem]")].find((one) => one.getAttribute("aria-label") === name || one.textContent === name)!;
const click = async (name: string) => { await act(async () => { button(name).click(); }); };
const show = async (children: ReactNode = createElement("p", { id: "chat" }, "chat")) => {
  await act(async () => { root.render(createElement(PageSplit, { threadId: "t1", canWrite: true, messageBox: 90, children })); });
  await act(async () => { openDocument("t1", "d1"); });
};

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} unobserve() {} });
  Object.defineProperty(HTMLElement.prototype, "clientWidth", { configurable: true, get: () => width });
  localStorage.clear();
  requests.length = 0;
  dispatched.length = 0;
  state.settingsOpen = false;
  width = 1000;
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => { closeDocument("t1", "d1"); closeSheet("t1", "s1"); root.unmount(); });
  host.remove();
  delete (HTMLElement.prototype as { clientWidth?: number }).clientWidth;
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe("a page and its chat", () => {
  it("shows them side by side where both fit, and gives the page the window and back", async () => {
    await show();
    expect(split()).toBe("beside");
    const chat = host.querySelector("#chat")!.parentElement!;
    expect(chat.style.width).toBe("380px");
    await click(en["page.full"]);
    expect(chat.className).toContain("hidden");
    await click(en["page.showChat"]);
    expect(chat.className).not.toContain("hidden");
  });

  it("widens the chat with the arrow keys, within limits, and remembers it", async () => {
    await show();
    const edge = host.querySelector<HTMLElement>("[role=separator]")!;
    const press = (key: string) => act(async () => { edge.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
    await press("ArrowRight");
    expect(edge.getAttribute("aria-valuenow")).toBe("396");
    expect(localStorage.getItem("seira-page-chat-width")).toBe("396");
    for (let i = 0; i < 12; i++) await press("ArrowRight");
    expect(edge.getAttribute("aria-valuenow")).toBe("520");
  });

  it("shows one at a time where they don't fit, above the message box", async () => {
    width = 600;
    await show();
    expect(split()).toBe("over");
    expect(slot().style.bottom).toBe("90px");
    expect(host.querySelector("[data-chat-covered]")).not.toBeNull();
    await click(en["page.tab.chat"]);
    expect(slot().className).toContain("hidden");
    expect(host.querySelector("[data-chat-covered]")).toBeNull();
    await click(en["page.tab.page"]);
    expect(slot().className).not.toContain("hidden");
  });

  it("puts what the page covers out of sight and of reach, and brings it back on the Chat tab", async () => {
    const rule = /\[data-chat-covered\][^{]*\{[^}]*\}/.exec(readFileSync("src/styles.css", "utf8"))![0];
    const style = document.head.appendChild(document.createElement("style"));
    style.textContent = rule;
    width = 600;
    await show();
    // Fresh elements each time: happy-dom keeps a style it computed before an ancestor changed.
    const seen = () => ["data-glass-bar", "data-reading-prompt", "data-turn-ruler", "data-jump-latest"].map((name) => {
      const part = slot().previousElementSibling!.appendChild(document.createElement("div"));
      part.setAttribute(name, "");
      const { visibility } = getComputedStyle(part);
      part.remove();
      return visibility;
    });
    expect(seen()).toEqual(["hidden", "hidden", "hidden", "hidden"]);
    await click(en["page.tab.chat"]);
    expect(seen()).not.toContain("hidden");
    style.remove();
  });

  it("takes the place of the side panel when that makes room, and gives it back", async () => {
    width = 600;
    state.settingsOpen = true;
    vi.stubGlobal("innerWidth", 1280);
    await show();
    expect(dispatched).toEqual([{ type: "toggleSettings", open: false }]);
    await act(async () => { closeDocument("t1", "d1"); });
    expect(split()).toBeNull();
    expect(dispatched.at(-1)).toEqual({ type: "toggleSettings", open: true });
  });

  it("leaves the side panel closed when the person leaves the chat with the page open", async () => {
    width = 600;
    state.settingsOpen = true;
    vi.stubGlobal("innerWidth", 1280);
    await show();
    await act(async () => { root.render(null); });
    expect(dispatched).toEqual([{ type: "toggleSettings", open: false }]);
  });

  it("comes to the front when the person opens it again from its card", async () => {
    width = 600;
    await show();
    await click(en["page.tab.chat"]);
    await act(async () => { openDocument("t1", "d1"); });
    expect(slot().className).not.toContain("hidden");
  });

  it("shows the chat's errors above a page that covers it, and in the chat otherwise", async () => {
    width = 600;
    await act(async () => { root.render(createElement(PageSplit, { threadId: "t1", canWrite: true, messageBox: 90, notices: createElement("b", null, "no connection"),
      children: createElement("p", { id: "chat" }, createElement(ChatNotices)) })); });
    expect(host.querySelector("#chat")!.textContent).toBe("no connection");
    await act(async () => { openDocument("t1", "d1"); });
    expect(host.querySelector("#chat")!.textContent).toBe("");
    expect(host.textContent).toContain("no connection");
  });

  it("says Saved after a save that worked, not after one that failed", async () => {
    const at = (saving: boolean, failed: boolean) => act(async () => { root.render(createElement(PageBar, { threadId: "t1", kind: "document", id: "d1", title: "Brief", saving, failed, onClose: closed })); });
    const says = () => host.querySelector("[role=status]")!.textContent;
    await at(false, false); expect(says()).toBe("");
    await at(true, false); expect(says()).toBe(en["page.saving"]);
    await at(false, false); expect(says()).toBe(en["page.saved"]);
    await at(true, false); await at(false, true); expect(says()).toBe("");
    await at(false, false); expect(says()).toBe("");
    await at(true, true); await at(false, false); expect(says()).toBe(en["page.saved"]);
  });

  it("switches to another page of the chat from the page's name", async () => {
    await show();
    await click(en["page.menuFor"].replace("{title}", "Brief"));
    const rows = [...document.querySelectorAll("[role=menuitemradio]")].map((row) => row.textContent);
    expect(rows.map((row) => /Prices|Brief|Plan/.exec(row!)![0])).toEqual(["Prices", "Brief", "Plan"]);
    await act(async () => { document.querySelector<HTMLElement>("[role=menuitemradio]")!.click(); });
    expect(slot().textContent).toBe("the sheet");
  });

  it("renames the page, and deletes it only after the question", async () => {
    await show();
    const menu = en["page.menuFor"].replace("{title}", "Brief");
    await click(menu);
    await click(en["page.rename"]);
    const field = host.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(field, "Launch brief ");
      field.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { field.focus(); field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(renamed).toHaveBeenCalledWith("Launch brief", 7);
    await click(menu);
    await click(en["page.delete"]);
    expect(requests.some((one) => one.method === "DELETE")).toBe(false);
    await act(async () => { [...document.querySelectorAll<HTMLElement>("[role=dialog] button, [role=alertdialog] button")].find((one) => one.textContent === en["common.delete"])!.click(); });
    expect(requests.at(-1)).toEqual({ url: "/api/documents/d1", method: "DELETE" });
    expect(closed).toHaveBeenCalled();
  });
});
