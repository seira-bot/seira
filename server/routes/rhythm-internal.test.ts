import { describe, expect, it, vi } from "vitest";

import { createRhythmInternalRoutes, RHYTHM_GUEST, RHYTHM_NONE } from "./rhythm-internal.ts";
import { PASS } from "./table.ts";

function call(deps: Parameters<typeof createRhythmInternalRoutes>[0], path = "/api/internal/rhythm", method = "GET") {
  const answers: Array<[number, unknown]> = [];
  const done = createRhythmInternalRoutes(deps)({ method, path, res: {} as never, threadId: "t-1", json: ((_res: unknown, status: number, value: unknown) => { answers.push([status, value]); }) as never });
  return { done, answers };
}

describe("the person_rhythm internal route", () => {
  it("answers with the text", async () => {
    const one = call({ text: () => "words", guestDriven: () => false });
    await one.done;
    expect(one.answers).toEqual([[200, { text: "words" }]]);
  });
  it("refuses a conversation that a guest drives, without reading", async () => {
    const text = vi.fn(() => "words");
    const one = call({ text, guestDriven: (id) => id === "t-1" });
    await one.done;
    expect(one.answers).toEqual([[403, { error: RHYTHM_GUEST }]]);
    expect(text).not.toHaveBeenCalled();
  });
  it("answers 404 where there is no rhythm", async () => {
    const one = call({ text: () => null, guestDriven: () => false });
    await one.done;
    expect(one.answers).toEqual([[404, { error: RHYTHM_NONE }]]);
  });
  it("passes on other paths, other methods and a missing dependency", async () => {
    const deps = { text: () => "x", guestDriven: () => false };
    await expect(call(deps, "/api/internal/other").done).resolves.toBe(PASS);
    await expect(call(deps, "/api/internal/rhythm", "POST").done).resolves.toBe(PASS);
    await expect(call(undefined).done).resolves.toBe(PASS);
  });
});
