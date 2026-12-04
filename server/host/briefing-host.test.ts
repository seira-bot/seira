import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { rhythmSystemPrompt } from "../system-prompt.ts";
import { createBriefingHost } from "./briefing-host.ts";
import { RHYTHM_FILE } from "./owner-rhythm.ts";
import { RHYTHM_LINE_MAX } from "./rhythm-words.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const OWNER = { kind: "loopback", scopes: ["admin", "client"] } as never;

function setup(options: { available?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "seira-host-"));
  dirs.push(dir);
  let now = Date.parse("2026-11-27T07:00:00Z");
  const brief = {
    timeZone: () => "UTC", nextWakeAt: () => null,
    deckSource: () => ({ now, intro: false, needs: [], meetings: null, emails: [], routines: [] }),
    dismissEmail: () => {}, restoreEmail: () => {}, draftRecords: () => [],
  };
  const host = createBriefingHost({
    dataDir: dir, now: () => now, available: () => options.available ?? true, isOwner: () => true, ownerThread: (threadId) => threadId === "own", brief: () => brief as never,
    routines: () => null, botName: () => "Ada", mainThread: () => undefined, threadBusy: () => false, startTurn: async () => undefined,
  });
  const learn = (days: number) => {
    for (let day = 0; day < days; day += 1) {
      for (let minute = 7 * 60; minute <= 12 * 60; minute += 15) {
        now = Date.parse("2026-11-27T00:00:00Z") + day * 86_400_000 + minute * 60_000;
        host.rhythm.ping("active");
      }
    }
    now = Date.parse("2026-11-27T00:00:00Z") + days * 86_400_000 + 10 * 3_600_000;
  };
  return { host, dir, learn, at: (value: number) => { now = value; } };
}

describe("the briefing host", () => {
  it("tells which conversations are the owner's own", () => {
    const s = setup();
    expect(s.host.ownerThread("own")).toBe(true);
    expect(s.host.ownerThread("other")).toBe(false);
  });
  it("gives the morning clock of the day it is asked for", () => {
    const s = setup();
    s.learn(6);
    expect(s.host.morningClock("2026-12-07")).toBe("06:45");
    expect(s.host.morningClock()).toBe(s.host.morningClock(s.host.rhythm.today()));
  });
  it("gives no prompt line and a still-learning answer until five days are counted", () => {
    const s = setup();
    s.learn(4);
    expect(s.host.promptLine()).toBe("");
    expect(s.host.toolText()).toContain("Still learning");
    expect(s.host.toolText()).toContain("1 more day");
  });
  it("gives one short line that says what is usual, once five days are counted", () => {
    const s = setup();
    s.learn(6);
    const line = s.host.promptLine();
    expect(line).toContain("usually");
    expect(line.length).toBeLessThanOrEqual(RHYTHM_LINE_MAX);
    expect(s.host.toolText()).toContain(line);
    expect(rhythmSystemPrompt(line)).toBe(`\n\n${line}\n`);
    expect(rhythmSystemPrompt("")).toBe("");
  });
  it("keeps the line the same for the whole local day, even when more is recorded", () => {
    const s = setup();
    s.learn(6);
    const first = s.host.promptLine();
    s.host.rhythm.sent("bot", Date.parse("2026-12-03T10:00:00Z"));
    s.host.rhythm.ping("typing");
    expect(s.host.promptLine()).toBe(first);
  });
  it("times the morning brief from the rhythm once it is learned, and from 08:00 before", () => {
    const s = setup();
    expect(s.host.morningClock()).toBe("08:00");
    s.learn(6);
    expect(s.host.morningClock()).toBe("06:45");
  });
  it("records nothing and says nothing where there is no brief", () => {
    const s = setup({ available: false });
    s.learn(6);
    s.host.rhythm.flush();
    expect(existsSync(join(s.dir, RHYTHM_FILE))).toBe(false);
    expect(s.host.promptLine()).toBe("");
    expect(s.host.toolText()).toBeNull();
    expect(s.host.morningClock()).toBeUndefined();
  });
  it("forgets what it learned, and the line goes with it the next day", () => {
    const s = setup();
    s.learn(6);
    s.host.rhythm.forget();
    expect(s.host.rhythm.view()!.daysCounted).toBe(0);
    s.at(Date.parse("2026-12-04T10:00:00Z"));
    expect(s.host.promptLine()).toBe("");
  });
  it("offers the briefing and the rhythm routes", () => {
    expect(setup().host.routes).toHaveLength(2);
    expect(OWNER).toBeTruthy();
  });
});
