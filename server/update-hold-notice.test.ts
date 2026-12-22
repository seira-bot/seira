import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { createUpdateHoldNotice, UPDATE_HOLD_NOTICE_MS, updateHoldNotification } from "./update-hold-notice.ts";

const START = 1_800_000_000_000;
let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seira-update-hold-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

function notice(file = join(dir, "notice.json")) {
  const state = { now: START, held: { id: "req-0001", since: START } as { id: string; since: number | null } | null };
  const tell = vi.fn();
  const make = () => createUpdateHoldNotice({ file, holding: () => state.held, tell, now: () => state.now });
  return { state, tell, make };
}

describe("the notice for an update that holds bots", () => {
  it("is told on the first refusal after the limit, once for each update, also after a restart", () => {
    const { state, tell, make } = notice();
    const refused = make();
    state.now = START + UPDATE_HOLD_NOTICE_MS;
    refused();
    expect(tell).not.toHaveBeenCalled();
    state.now += 1;
    refused();
    refused();
    make()();
    expect(tell).toHaveBeenCalledTimes(1);
    state.held = { id: "req-0002", since: START };
    make()();
    expect(tell).toHaveBeenCalledTimes(2);
  });

  it("is not told when nothing is known to hold", () => {
    const { state, tell, make } = notice();
    state.now = START + 10 * UPDATE_HOLD_NOTICE_MS;
    state.held = null;
    make()();
    expect(tell).not.toHaveBeenCalled();
  });

  it("counts from the first refusal when the start is not known", () => {
    const { state, tell, make } = notice();
    state.held = { id: "unreadable", since: null };
    const refused = make();
    refused();
    state.now += UPDATE_HOLD_NOTICE_MS;
    refused();
    expect(tell).not.toHaveBeenCalled();
    state.now += 1;
    refused();
    expect(tell).toHaveBeenCalledTimes(1);
  });

  it("is told once for each start when its file can't be written, and never breaks the refusal", () => {
    const { state, tell, make } = notice(join(dir, "missing", "\0", "notice.json"));
    vi.spyOn(console, "warn").mockImplementation(() => {});
    tell.mockImplementation(() => {
      throw new Error("no feed");
    });
    state.now = START + UPDATE_HOLD_NOTICE_MS + 1;
    const refused = make();
    expect(refused).not.toThrow();
    refused();
    expect(tell).toHaveBeenCalledTimes(1);
  });

  it("names the steps with the words that the app shows", () => {
    const words = JSON.parse(readFileSync(new URL("../src/locales/en.json", import.meta.url), "utf8")) as Record<string, string>;
    const note = updateHoldNotification({ id: "b1", name: "Seira", threadId: "t1" }, "en");
    expect(note).toMatchObject({ kind: "incident", botId: "b1", threadId: "t1" });
    expect(note.body).toContain(words["serverUpdate.resolve"]);
  });
});
