// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { initialState, type Action, type Bot } from "@/state/store";

vi.mock("@/lib/interface-mode", async (original) => ({
  ...await original<typeof import("@/lib/interface-mode")>(),
  useAdvancedMode: () => false,
}));
vi.mock("./DesktopCapabilities", () => ({ useDesktopCapabilities: () => ({}) }));

import { BotListItem, botRowProps } from "./Sidebar";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const bot: Bot = {
  id: "seira", threadId: "main", mainThreadId: "main", name: "Seira", title: "", description: "", notifications: true, color: "chrome",
  unread: false, modelSelection: { instanceId: "fake", model: "m" }, messages: [],
  tasks: [
    { threadId: "main", title: "Main", createdAt: 1 },
    { threadId: "work", title: "Work", createdAt: 5, updatedAt: 50, unread: true },
  ],
};
let host: HTMLElement;
let root: Root;

beforeEach(() => { host = document.createElement("div"); document.body.append(host); root = createRoot(host); });
afterEach(async () => { await act(async () => { root.unmount(); }); document.body.innerHTML = ""; });

describe("a bot row's badge", () => {
  it("sits beside the row's button, not inside it, and still opens the marked thread", async () => {
    const dispatch = vi.fn<(action: Action) => void>();
    const props = botRowProps({ ...initialState, bots: [bot], selectedId: "", activeView: "chat" }, dispatch, bot, { density: "comfortable", query: "", onMenu: vi.fn() });
    await act(async () => { root.render(createElement(BotListItem, props)); });
    const row = host.querySelector<HTMLElement>("[data-sidebar-bot-row]")!;
    const badge = host.querySelector<HTMLButtonElement>("[data-bot-mark-badge]")!;
    expect(row.getAttribute("role")).toBe("button");
    expect(row.contains(badge)).toBe(false);
    expect(row.parentElement!.contains(badge)).toBe(true);
    await act(async () => { badge.click(); });
    expect(dispatch).toHaveBeenCalledWith({ type: "switchTask", botId: "seira", threadId: "work" });
  });
});
