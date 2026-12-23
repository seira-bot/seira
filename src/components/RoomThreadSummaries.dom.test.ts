// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { Action, Group, Message } from "@/state/store";
import { loadedThreadReplies } from "./RoomThreadPill";
import { RoomThreadSummaries, roomThreadSummaries } from "./RoomThreadSummaries";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const line = (id: string, text: string, at: number, extra: Partial<Message> = {}): Message => ({ id, role: "user", kind: "text", text, at, ...extra });
const today = new Date(2026, 11, 21, 9, 0).getTime();
const roomOf = (messages: Message[]) => ({ id: "room", threadId: "room-thread", name: "Launch", messages } as unknown as Group);

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 21, 18, 0) });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

const render = async (group: Group, dispatch: (action: Action) => void = () => {}) => {
  await act(async () => { root.render(createElement(RoomThreadSummaries, { group, dispatch })); });
};
const summaryIds = () => [...host.querySelectorAll("[data-room-thread-summary]")].map((node) => node.getAttribute("data-room-thread-summary"));

it("shows one line for a thread with replies and none for a message without replies", async () => {
  await render(roomOf([
    line("root", "Who checks   the export\nnumbers?", today, { replyCount: 2 }),
    line("aside", "Lunch at noon", today + 1),
    line("r1", "Mira can", today + 60_000, { threadRootId: "root" }),
    line("r2", "On it", today + 3_600_000, { threadRootId: "root" }),
  ]));
  expect(summaryIds()).toEqual(["root"]);
  const summary = host.querySelector("[data-room-thread-summary]")!;
  expect(summary.textContent).toContain("Who checks the export numbers?");
  expect(summary.textContent).toContain("2 replies");
  expect(summary.textContent).toContain("10:00");
  expect(host.textContent).not.toContain("Lunch at noon");
});

it("renders nothing in a room without replies", async () => {
  await render(roomOf([line("a", "Hello", today), line("b", "Hi", today + 1)]));
  expect(host.querySelector("[data-room-thread-summaries]")).toBeNull();
});

it("opens the thread panel for the clicked line", async () => {
  const dispatch = vi.fn();
  await render(roomOf([line("root", "Plan", today), line("r1", "Yes", today + 1, { threadRootId: "root" })]), dispatch);
  await act(async () => { host.querySelector<HTMLButtonElement>("[data-room-thread-summary]")!.click(); });
  expect(dispatch).toHaveBeenCalledWith({ type: "selectRoomThreadRoot", threadId: "room-thread", rootId: "root" });
});

it("lists the newest reply first and shows three lines until more is clicked", async () => {
  const messages = ["a", "b", "c", "d"].flatMap((id, index) => [
    line(id, `Topic ${id}`, today + index),
    line(`${id}-reply`, "ok", today + 1_000 * (index === 1 ? 10 : index + 1), { threadRootId: id }),
  ]);
  await render(roomOf(messages));
  expect(summaryIds()).toEqual(["b", "d", "c"]);
  const more = host.querySelector<HTMLButtonElement>("[data-room-thread-summaries-more]")!;
  expect(more.textContent).toBe("1 more thread");
  await act(async () => { more.click(); });
  expect(summaryIds()).toEqual(["b", "d", "c", "a"]);
  expect(host.querySelector("[data-room-thread-summaries-more]")).toBeNull();
});

it("counts a live reply the root's count does not have yet, and skips a thread whose first message is not loaded", () => {
  expect(roomThreadSummaries([
    line("root", "Plan", 1, { replyCount: 1 }),
    line("r1", "one", 2, { threadRootId: "root" }),
    line("r2", "two", 3, { threadRootId: "root" }),
    line("r3", "orphan", 4, { threadRootId: "paged-out" }),
  ])).toEqual([{ rootId: "root", excerpt: "Plan", replies: 2, lastReplyAt: 3 }]);
});

it("shows the date as well when the last reply is from another day", async () => {
  await render(roomOf([line("root", "Plan", today - 86_400_000 * 3), line("r1", "Yes", today - 86_400_000 * 3 + 1, { threadRootId: "root" })]));
  expect(host.querySelector("[data-room-thread-summary]")!.textContent).toMatch(/Dec 18/);
});

it("counts replies only, not the tool steps and digests of the turns that gave them", () => {
  const step = (id: string, kind: Message["kind"], at: number): Message => ({ id, role: "bot", kind, at, threadRootId: "root" });
  const messages = [line("root", "Start", today), line("r1", "Go", today + 1, { threadRootId: "root" }), step("tool", "activity", today + 2), step("digest", "digest", today + 3)];
  expect(roomThreadSummaries(messages)).toEqual([{ rootId: "root", excerpt: "Start", replies: 1, lastReplyAt: today + 1 }]);
  expect(loadedThreadReplies(messages)).toEqual(new Map([["root", 1]]));
});
