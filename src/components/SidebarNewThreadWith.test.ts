// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { Action } from "@/state/store";
import { NewThreadWithItem, threadBots } from "./SidebarNewThreadWith";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bots = [
  { id: "writer", name: "Writer" },
  { id: "scout", name: "Scout", yourAccess: "edit" as const },
  { id: "viewer", name: "Viewer", yourAccess: "view" as const },
  { id: "old", name: "Old", hidden: true },
  { id: "gone", name: "Gone", movedTo: "cloud" as never },
];
const dispatch = vi.fn<(action: Action) => void>();
const onClose = vi.fn();
let host: HTMLElement;
let root: Root;

const mount = async (list = bots) => { await act(async () => { root.render(createElement(NewThreadWithItem, { bots: list, dispatch, itemClass: "item", onClose })); }); };
const item = () => host.querySelector<HTMLButtonElement>("[data-new-thread-with]");

beforeEach(() => { dispatch.mockClear(); onClose.mockClear(); host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => { root.unmount(); }); document.body.innerHTML = ""; });

describe("the + menu's New thread with…", () => {
  it("lists the bots a person can start a thread with: not archived, not moved, not view-only", () => {
    expect(threadBots(bots).map((bot) => bot.id)).toEqual(["writer", "scout"]);
  });

  it("opens a list of those bots and starts a new thread with the one picked", async () => {
    await mount();
    expect(item()!.textContent).toBe("New thread with…");
    expect(host.querySelector("[data-new-thread-bot]")).toBeNull();
    await act(async () => { item()!.click(); });
    expect([...host.querySelectorAll("[data-new-thread-bot]")].map((row) => row.textContent)).toEqual(["Writer", "Scout"]);
    await act(async () => { host.querySelector<HTMLElement>('[data-new-thread-bot="scout"]')!.click(); });
    expect(dispatch).toHaveBeenCalledWith({ type: "newTask", botId: "scout" });
    expect(onClose).toHaveBeenCalled();
  });

  it("is not there without a bot to start a thread with", async () => {
    await mount([{ id: "viewer", name: "Viewer", yourAccess: "view" as const }]);
    expect(item()).toBeNull();
  });
});
