import { expect, it } from "vitest";

import { createThreadScopeResets } from "./thread-scope-resets.ts";

it("asks for a new session on the first turn after a thread turn, then not again", () => {
  const resets = createThreadScopeResets();
  expect(resets.take("room", false)).toBe(false);
  expect(resets.take("room", true)).toBe(false);
  expect(resets.take("room", true)).toBe(false);
  expect(resets.take("room", false)).toBe(true);
  expect(resets.take("room", false)).toBe(false);
});

it("keeps each room thread apart", () => {
  const resets = createThreadScopeResets();
  resets.take("one", true);
  expect(resets.take("two", false)).toBe(false);
  expect(resets.take("one", false)).toBe(true);
});
