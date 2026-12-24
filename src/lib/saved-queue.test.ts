import { expect, it } from "vitest";
import { released, waitedTooLong, type QueuedMessage } from "./saved-queue";

const HOUR = 60 * 60 * 1_000;
const message: QueuedMessage = { id: "a", key: "k", access: "owner", seq: 1, ownerId: "b", threadId: "t", room: false, chatName: "B", text: "hi", at: 100 * HOUR, askedAt: 0, agreed: [], state: "failed" };

it("asks after 24 hours, also when the clock went back by that much", () => {
  for (const [hours, late] of [[124, false], [125, true], [76, false], [75, true]] as const) expect(waitedTooLong(message, hours * HOUR), `${hours}`).toBe(late);
});

it("a yes counts only for the questions that were shown", () => {
  expect(released(message, ["wakes"], 130 * HOUR)).toMatchObject({ state: "waiting", askedAt: 0, agreed: ["wakes"] });
  expect(released({ ...message, agreed: ["wakes"] }, ["late", "stops"], 130 * HOUR)).toMatchObject({ askedAt: 130 * HOUR, agreed: ["wakes", "stops"] });
});
