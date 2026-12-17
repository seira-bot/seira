import { expect, it } from "vitest";
import { forkView } from "./fork-view";
import type { Message } from "@/state/store";

const message = (id: string, parentId: string | null, text = id): Message => ({ id, parentId, role: "user", kind: "text", text, at: 1 });
const history = [message("a", null), message("b", "a"), message("start", "b")];

it("folds the messages before the fork start and keeps what came after it", () => {
  const reply = message("reply", "start");
  const view = forkView([...history, reply], reply.id, "start");
  expect(view.earlier).toBe(2);
  expect(view.start?.id).toBe("start");
  expect(view.after.map((item) => item.id)).toEqual(["reply"]);
});

it("counts only the text messages before the start", () => {
  const activity: Message = { ...message("tool", "b"), kind: "activity" };
  const start = message("start", "tool");
  expect(forkView([...history.slice(0, 2), activity, start], "start", "start").earlier).toBe(2);
});

it("shows nothing after the start for a new fork", () => {
  const view = forkView(history, "start", "start");
  expect(view).toMatchObject({ earlier: 2, after: [] });
});

it("keeps every branch after the start, so the branch switcher still sees siblings", () => {
  const first = message("first", "start");
  const second = message("second", "start");
  expect(forkView([...history, first, second], second.id, "start").after.map((item) => item.id)).toEqual(["first", "second"]);
});

it("shows the whole path when the start is unknown", () => {
  expect(forkView(history, "start", undefined)).toEqual({ earlier: 0, start: null, after: history });
  expect(forkView(history, "start", "gone").start).toBeNull();
});
