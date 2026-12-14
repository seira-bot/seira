// @vitest-environment happy-dom
import { createElement, useState } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { requestChatFind, useChatFindOpen, useChatFindRequests, useChatFindShortcut } from "./chat-find";

let root: Root;
let container: HTMLDivElement;
const seen: Record<string, boolean> = {};

function Chat({ threadId }: { threadId: string }) {
  const [open, setOpen] = useState(false);
  useChatFindRequests(threadId, open, setOpen);
  return createElement("span", { "data-find": open ? "open" : "closed" });
}
function Menu({ threadId }: { threadId: string }) {
  seen[threadId] = useChatFindOpen(threadId);
  return null;
}
function ShortcutChat({ panel, panelOpen }: { panel: boolean; panelOpen: boolean }) {
  const [open, setOpen] = useState(false);
  useChatFindShortcut(panel, panelOpen, setOpen);
  return createElement("span", { "data-panel": panel ? "fork" : "main", "data-open": open ? "yes" : "no" });
}
const bar = () => container.querySelector("[data-find]")?.getAttribute("data-find");
const render = (threadId: string) => flushSync(() => root.render([
  createElement(Chat, { key: "chat", threadId }),
  createElement(Menu, { key: "menu", threadId }),
  createElement(Menu, { key: "other", threadId: "elsewhere" }),
]));

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  flushSync(() => root.unmount());
  container.remove();
});

describe("the chat find shortcut", () => {
  const press = (init: KeyboardEventInit) =>
    flushSync(() => { document.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });
  const open = () => container.querySelector("[data-open]")?.getAttribute("data-open");

  it("opens on Ctrl+F, also from the physical F key of a Russian layout", () => {
    flushSync(() => root.render(createElement(ShortcutChat, { panel: false, panelOpen: false })));
    press({ key: "а", code: "KeyF" });
    expect(open()).toBe("no");
    press({ key: "а", code: "KeyF", ctrlKey: true });
    expect(open()).toBe("yes");
  });

  it.each([{ ctrlKey: true }, { metaKey: true }])("leaves Find to Settings until it closes (%o)", (modifier) => {
    flushSync(() => root.render(createElement(ShortcutChat, { panel: false, panelOpen: false })));
    const sheet = document.createElement("div");
    sheet.dataset.settingsPageOpen = "appearance";
    container.append(sheet);
    const find = new KeyboardEvent("keydown", { key: "f", bubbles: true, cancelable: true, ...modifier });
    flushSync(() => { sheet.dispatchEvent(find); });
    expect(find.defaultPrevented).toBe(false);
    expect(open()).toBe("no");
    sheet.remove();
    press({ key: "f", ...modifier });
    expect(open()).toBe("yes");
  });

  it("does not open on AltGr text typed on the F key", () => {
    flushSync(() => root.render(createElement(ShortcutChat, { panel: false, panelOpen: false })));
    press({ key: "ƒ", code: "KeyF", ctrlKey: true, altKey: true });
    expect(open()).toBe("no");
  });
});

describe("the chat find bar, opened from a menu outside the chat", () => {
  it("toggles the bar of the chat on that thread and tells menus it is open", () => {
    render("t1");
    expect(bar()).toBe("closed");
    flushSync(() => requestChatFind("t1"));
    expect(bar()).toBe("open");
    expect(seen).toMatchObject({ t1: true, elsewhere: false });
    flushSync(() => requestChatFind("t1"));
    expect(bar()).toBe("closed");
    expect(seen.t1).toBe(false);
  });

  it("ignores a request for another thread", () => {
    render("t1");
    flushSync(() => requestChatFind("t2"));
    expect(bar()).toBe("closed");
  });

  it("follows the chat to its new thread, and forgets the bar once the chat is gone", () => {
    render("t1");
    render("t2");
    flushSync(() => requestChatFind("t2"));
    expect(bar()).toBe("open");
    expect(seen.t2).toBe(true);
    flushSync(() => root.render(createElement(Menu, { threadId: "t2" })));
    expect(seen.t2).toBe(false);
  });
});

it("routes Cmd+F to the fork when its panel is open", () => {
  flushSync(() => root.render([
    createElement(ShortcutChat, { key: "main", panel: false, panelOpen: true }),
    createElement(ShortcutChat, { key: "fork", panel: true, panelOpen: true }),
  ]));
  flushSync(() => window.dispatchEvent(new KeyboardEvent("keydown", { key: "f", metaKey: true, cancelable: true })));
  expect(container.querySelector('[data-panel="main"]')?.getAttribute("data-open")).toBe("no");
  expect(container.querySelector('[data-panel="fork"]')?.getAttribute("data-open")).toBe("yes");
});
