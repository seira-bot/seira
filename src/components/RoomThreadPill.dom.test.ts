// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { initialState, reducer } from "@/state/store";
import { RoomThreadPill } from "./RoomThreadPill";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let host: HTMLDivElement;
let root: Root;
const dispatch = vi.fn();
const mount = async (replyCount?: number) => {
  await act(async () => { root.render(createElement(RoomThreadPill, { threadId: "room-thread", message: { id: "root", replyCount }, dispatch })); });
};
const pill = () => host.querySelector<HTMLButtonElement>("[data-room-thread-pill]");

beforeEach(() => {
  dispatch.mockReset();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
});

it("shows no pill on a message without replies", async () => {
  await mount();
  expect(pill()).toBeNull();
  await mount(0);
  expect(pill()).toBeNull();
});

it("shows the reply count", async () => {
  await mount(1);
  expect(pill()?.textContent).toBe("1 reply");
  await mount(4);
  expect(pill()?.textContent).toBe("4 replies");
});

it("opens the thread of the message on click", async () => {
  await mount(2);
  await act(async () => { pill()!.click(); });
  expect(dispatch).toHaveBeenCalledWith({ type: "selectRoomThreadRoot", threadId: "room-thread", rootId: "root" });
  const opened = reducer(initialState, dispatch.mock.calls[0]![0]);
  expect(opened.roomThreadRoot).toEqual({ threadId: "room-thread", rootId: "root" });
  expect(reducer(opened, { type: "selectRoomThreadRoot", threadId: "room-thread", rootId: null }).roomThreadRoot).toBeNull();
});
