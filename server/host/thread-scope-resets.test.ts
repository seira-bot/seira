import { expect, it } from "vitest";

import { createThreadScopeResets } from "./thread-scope-resets.ts";

/** One turn, handed to its engine. */
function turn(resets: ReturnType<typeof createThreadScopeResets>, room: string, bot: string, engine: string, scoped: boolean): boolean {
  const next = resets.begin(room, bot, engine, scoped);
  next.handedOver();
  return next.reset;
}

it("asks for a new session on the first turn after a thread turn, then not again", () => {
  const resets = createThreadScopeResets();
  expect(turn(resets, "room", "a", "x", false)).toBe(false);
  expect(turn(resets, "room", "a", "x", true)).toBe(false);
  expect(turn(resets, "room", "a", "x", true)).toBe(false);
  expect(turn(resets, "room", "a", "x", false)).toBe(true);
  expect(turn(resets, "room", "a", "x", false)).toBe(false);
});

it("keeps each room apart", () => {
  const resets = createThreadScopeResets();
  turn(resets, "one", "a", "x", true);
  expect(turn(resets, "two", "a", "x", false)).toBe(false);
  expect(turn(resets, "one", "a", "x", false)).toBe(true);
});

it("keeps each member apart: A in a thread, B in the room, A in the room", () => {
  const resets = createThreadScopeResets();
  expect(turn(resets, "room", "a", "x", true)).toBe(false);
  expect(turn(resets, "room", "b", "x", false)).toBe(false);
  expect(turn(resets, "room", "a", "x", false)).toBe(true);
  expect(turn(resets, "room", "a", "x", false)).toBe(false);
});

it("asks each member that answered in a thread, once each", () => {
  const resets = createThreadScopeResets();
  turn(resets, "room", "a", "x", true);
  turn(resets, "room", "b", "x", true);
  expect(turn(resets, "room", "b", "x", false)).toBe(true);
  expect(turn(resets, "room", "a", "x", false)).toBe(true);
  expect(turn(resets, "room", "a", "x", false)).toBe(false);
  expect(turn(resets, "room", "b", "x", false)).toBe(false);
});

it("keeps each engine apart: a member's turn on another engine does not use up the reset", () => {
  const resets = createThreadScopeResets();
  turn(resets, "room", "a", "x", true);
  expect(turn(resets, "room", "a", "y", false)).toBe(false);
  expect(turn(resets, "room", "a", "x", false)).toBe(true);
});

it("keeps the reset until a turn that carried it has been handed to its engine", () => {
  const resets = createThreadScopeResets();
  turn(resets, "room", "a", "x", true);
  // The dispatch failed or was cancelled: the next turn must ask again.
  expect(resets.begin("room", "a", "x", false).reset).toBe(true);
  expect(resets.begin("room", "a", "x", false).reset).toBe(true);
  const handed = resets.begin("room", "a", "x", false);
  expect(handed.reset).toBe(true);
  handed.handedOver();
  expect(resets.begin("room", "a", "x", false).reset).toBe(false);
});

it("keeps the reset when a thread turn itself fails to dispatch", () => {
  const resets = createThreadScopeResets();
  resets.begin("room", "a", "x", true);
  expect(turn(resets, "room", "a", "x", false)).toBe(true);
});
