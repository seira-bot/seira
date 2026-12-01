// @vitest-environment happy-dom
import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Group } from "@/state/store";
import type { SidebarMenuItem } from "./SidebarPopoverMenu";

const fixture = vi.hoisted(() => ({ dispatch: vi.fn(), live: [] as Group[] }));
vi.mock("@/state/store", async (importOriginal) => {
  const original = await importOriginal<typeof import("@/state/store")>();
  return { ...original, useStore: () => ({ state: { ...original.initialState, groups: fixture.live }, dispatch: fixture.dispatch }) };
});
vi.mock("@/lib/thread-preferences", () => ({ useShowThreads: () => true }));
vi.mock("@/lib/chat-find", () => ({ requestChatFind: vi.fn(), useChatFindOpen: () => false }));
vi.mock("./SidebarPopoverMenu", async (importOriginal) => ({
  ...await importOriginal<typeof import("./SidebarPopoverMenu")>(),
  SidebarPopoverMenu: (props: { items: SidebarMenuItem[] }) => createElement("div", null, props.items.map((entry) =>
    createElement("button", { key: entry.key, "data-menu-key": entry.key, onClick: entry.onSelect }, entry.label))),
}));

const { RoomMoreMenu } = await import("./RoomMoreMenu");

const room = (patch: Partial<Group> = {}): Group => ({
  id: "desk", threadId: "launch", name: "Desk HQ", memberIds: [], defaultResponder: { kind: "mentions" }, bulletin: "",
  unread: false, createdAt: 1, setupCompletedAt: 1, messages: [],
  ...patch,
});

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  fixture.dispatch.mockClear();
  fixture.live = [];
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  delete (window as { ogb?: unknown }).ogb;
});

const show = (group: Group) => {
  fixture.live = [group];
  flushSync(() => root.render(createElement(RoomMoreMenu, { group })));
};
const deleteItem = () => host.querySelector<HTMLButtonElement>('[data-menu-key="delete"]');
const dialog = () => document.querySelector('[role="alertdialog"]');
const press = (element: Element | null | undefined) => flushSync(() => (element as HTMLElement).click());
const dialogButton = (label: string) => [...dialog()!.querySelectorAll("button")].find((button) => button.textContent === label);

describe("RoomMoreMenu delete item", () => {
  it("is offered for a group room, as the last item", () => {
    show(room());
    expect(deleteItem()?.textContent).toBe("Delete group chat");
    expect(host.querySelector("button:last-child")).toBe(deleteItem());
  });

  it("is not offered for a chat with one bot", () => {
    show(room({ dm: true }));
    expect(deleteItem()).toBeNull();
  });

  it("is not offered to a remote client", () => {
    (window as { ogb?: unknown }).ogb = { remoteClient: { active: true } };
    show(room());
    expect(deleteItem()).toBeNull();
  });

  it("asks first and deletes nothing until the person confirms", () => {
    show(room());
    expect(dialog()).toBeNull();
    press(deleteItem());
    expect(dialog()?.textContent).toContain("Delete Desk HQ?");
    expect(fixture.dispatch).not.toHaveBeenCalled();
    press(dialogButton("Delete group chat"));
    expect(fixture.dispatch).toHaveBeenCalledTimes(1);
    expect(fixture.dispatch).toHaveBeenCalledWith({ type: "deleteGroup", groupId: "desk" });
    expect(dialog()).toBeNull();
  });

  it("keeps the room when the person cancels", () => {
    show(room());
    press(deleteItem());
    press(dialogButton("Cancel"));
    expect(fixture.dispatch).not.toHaveBeenCalled();
    expect(dialog()).toBeNull();
  });

  it("deletes nothing when the room is removed while the dialog is open", () => {
    const desk = room();
    show(desk);
    press(deleteItem());
    expect(dialog()).not.toBeNull();
    fixture.live = [];
    flushSync(() => root.render(createElement(RoomMoreMenu, { group: desk })));
    expect(dialog()).toBeNull();
    expect(fixture.dispatch).not.toHaveBeenCalled();
  });
});
