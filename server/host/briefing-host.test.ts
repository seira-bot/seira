import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import type { RequestAuth } from "../request-auth.ts";
import { rhythmSystemPrompt } from "../system-prompt.ts";
import { DECK_FILE } from "./briefing-deck.ts";
import { lastWeekdays } from "./rhythm-suggestions.ts";
import { apiMade, createBriefingHost, onePersonPlace, othersInThread, ownerConversation, type BriefingPlace, type ConversationFences } from "./briefing-host.ts";
import { RHYTHM_FILE } from "./owner-rhythm.ts";
import { RHYTHM_LINE_MAX } from "./rhythm-words.ts";

const dirs: string[] = [];
afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });

const OWNER = { kind: "loopback", scopes: ["admin", "client"] } as never;

function setup(options: { available?: boolean; isOwner?: (auth: RequestAuth) => boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "seira-host-"));
  dirs.push(dir);
  let now = Date.parse("2026-11-27T07:00:00Z");
  const brief = {
    timeZone: () => "UTC", nextWakeAt: () => null,
    deckSource: () => ({ now, intro: false, needs: [], meetings: null, emails: [], routines: [] }),
    dismissEmail: () => {}, restoreEmail: () => {}, draftRecords: () => [],
  };
  const host = createBriefingHost({
    dataDir: dir, now: () => now, available: () => options.available ?? true, isOwner: options.isOwner ?? (() => true), ownerThread: (threadId) => threadId === "own", brief: () => brief as never,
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
  it("hands out the owner check of the place as it is, so no other admin passes for the owner", () => {
    const s = setup({ isOwner: (auth) => (auth as unknown as { who?: string }).who === "owner" });
    expect(s.host.isOwner({ who: "owner" } as never)).toBe(true);
    expect(s.host.isOwner({ who: "admin" } as never)).toBe(false);
  });
  it("offers the briefing and the rhythm routes", () => {
    expect(setup().host.routes).toHaveLength(2);
    expect(OWNER).toBeTruthy();
  });
});

describe("the place that keeps a rhythm", () => {
  const own: BriefingPlace = { hosted: false, team: false, cloud: false, personalCloud: false, shared: false, admins: [] };
  it("is a server of one person, with no sign-in list or one admin named by address", () => {
    expect(onePersonPlace(own)).toBe(true);
    expect(onePersonPlace({ ...own, admins: ["me@example.com"] })).toBe(true);
  });
  it("is not a server with two admins, a domain admin, a member or department limits", () => {
    expect(onePersonPlace({ ...own, admins: ["a@example.com", "b@example.com"] })).toBe(false);
    expect(onePersonPlace({ ...own, admins: ["@example.com"] })).toBe(false);
    expect(onePersonPlace({ ...own, shared: true })).toBe(false);
  });
  it("is a personal Cloud, and not a team's Cloud or a hosted workspace", () => {
    expect(onePersonPlace({ ...own, cloud: true, personalCloud: true })).toBe(true);
    expect(onePersonPlace({ ...own, cloud: true, personalCloud: false })).toBe(false);
    expect(onePersonPlace({ ...own, cloud: true, team: true })).toBe(false);
    expect(onePersonPlace({ ...own, hosted: true })).toBe(false);
  });
  it("records nothing and answers 404 on a server with two admins, a domain admin, a member or department limits, and records the one owner's ping", async () => {
    const shared = [{ ...own, admins: ["a@example.com", "b@example.com"] }, { ...own, admins: ["@example.com"] }, { ...own, shared: true }];
    for (const place of shared) {
      const s = setup({ available: onePersonPlace(place) });
      s.learn(2);
      s.host.rhythm.flush();
      expect(existsSync(join(s.dir, RHYTHM_FILE))).toBe(false);
      expect(s.host.rhythm.view()).toBeNull();
      const answers: number[] = [];
      await s.host.routes[1]!({ req: {} as never, res: {} as never, url: new URL("http://x/api/rhythm"), path: "/api/rhythm", method: "GET", auth: OWNER, json: ((_res: unknown, status: number) => { answers.push(status); }) as never, readBody: (async () => undefined) as never });
      expect(answers).toEqual([404]);
    }
    const one = setup({ available: onePersonPlace({ ...own, admins: ["me@example.com"] }) });
    one.learn(2);
    one.host.rhythm.flush();
    expect(existsSync(join(one.dir, RHYTHM_FILE))).toBe(true);
  });
});

describe("a conversation of the owner's own", () => {
  const open: ConversationFences = { botApi: () => false, outsideDriven: () => false, outsideStaysHere: () => false, confined: () => false, guestDriven: () => false, othersWrote: () => false, cloud: false, cloudOwnerOnly: () => false };
  const ask = (fences: Partial<ConversationFences>) => ownerConversation({ ...open, ...fences })("t");
  it("gets the line and the tool when no fence holds", () => {
    expect(ask({})).toBe(true);
    expect(ask({ cloud: true, cloudOwnerOnly: () => true })).toBe(true);
  });
  it("gets neither in a conversation a webhook or API key drives, one handed off from outside, a read-and-draft run or a guest's turn", () => {
    expect(ask({ botApi: () => true })).toBe(false);
    expect(ask({ outsideDriven: () => true })).toBe(false);
    expect(ask({ outsideStaysHere: () => true })).toBe(false);
    expect(ask({ confined: () => true })).toBe(false);
    expect(ask({ guestDriven: () => true })).toBe(false);
    expect(ask({ othersWrote: () => true })).toBe(false);
    expect(ask({ cloud: true, cloudOwnerOnly: () => false })).toBe(false);
  });
  it("feeds the prompt line, the tool and the sent count from the one check", () => {
    const s = setup();
    s.learn(6);
    const line = (threadId: string) => (s.host.ownerThread(threadId) ? s.host.promptLine() : "");
    expect(line("own")).toContain("usually");
    expect(line("webhook")).toBe("");
  });
});

describe("conversations the bot API made", () => {
  const store = (task: { botApi?: boolean; botApiAsOwner?: boolean } | undefined) => ({
    botByThread: (id: string) => (id === "t" ? { id: "bot" } : null),
    taskByThread: (botId: string, id: string) => (botId === "bot" && id === "t" ? task : undefined),
  });
  it("is true for a task the API made, also when its key acts as the owner", () => {
    expect(apiMade(store({ botApi: true, botApiAsOwner: true }))("t")).toBe(true);
    expect(apiMade(store({ botApi: true }))("t")).toBe(true);
  });
  it("is false for a task the API did not make, and for an unknown thread", () => {
    expect(apiMade(store({}))("t")).toBe(false);
    expect(apiMade(store(undefined))("t")).toBe(false);
    expect(apiMade(store({ botApi: true }))("other")).toBe(false);
  });
});

describe("a conversation others wrote in", () => {
  const owners = new Set(["me"]);
  const user = (id: string, sender?: string) => ({ id, role: "user", text: "hi", ...(sender ? { sender: { id: sender } } : {}) }) as never;
  it("is theirs when a past message came from someone who is not an owner", () => {
    expect(othersInThread([user("1", "me"), user("2", "guest")], undefined, owners)).toBe(true);
  });
  it("is theirs when someone who is not an owner started it", () => {
    expect(othersInThread([], "guest", owners)).toBe(true);
  });
  it("is the owner's with owner keys, messages without a sender, and no starter", () => {
    expect(othersInThread([user("1", "me"), user("2")], undefined, owners)).toBe(false);
    expect(othersInThread([user("1")], "me", owners)).toBe(false);
  });
});

describe("forgetting through the host", () => {
  function habitHost(every?: (fn: () => void, ms: number) => void, extra: { writeFile?: (path: string, data: string, options: { mode: number }) => void; deck?: unknown; learn?: boolean } = {}) {
    const dir = mkdtempSync(join(tmpdir(), "seira-host-"));
    dirs.push(dir);
    if (extra.deck !== undefined) writeFileSync(join(dir, DECK_FILE), `${JSON.stringify(extra.deck)}\n`);
    let now = Date.parse("2026-12-03T06:30:00Z");
    const brief = {
      timeZone: () => "UTC", nextWakeAt: () => null,
      deckSource: () => ({ facts: { now, intro: false, needs: [], meetings: null, emails: [], routines: [] }, botId: "chief", home: { botId: "chief", threadId: "chief-main" }, day: "2026-12-03", zone: "UTC" }),
      dismissEmail: () => {}, restoreEmail: () => {}, draftRecords: () => [],
    };
    const host = createBriefingHost({
      dataDir: dir, now: () => now, ...(every ? { every } : {}), ...(extra.writeFile ? { writeFile: extra.writeFile } : {}), available: () => true, isOwner: () => true, ownerThread: () => true, brief: () => brief as never,
      routines: () => null, botName: () => "Ada", mainThread: () => "ada-main", threadBusy: () => false, startTurn: async () => undefined,
    });
    const days = lastWeekdays("2026-12-03");
    if (extra.learn !== false) ["09:10", "09:20", "09:30", "09:40", "09:50", "14:00", "16:00"].forEach((clock, index) => host.rhythm.sent("bot-a", Date.parse(`${days[index]}T${clock}:00Z`)));
    return { host, dir, set: (value: number) => { now = value; } };
  }

  it("clears the cached prompt line and the day's saved suggestion on forget, and reports the save", () => {
    const s = habitHost();
    for (let day = 0; day < 6; day += 1) for (let minute = 7 * 60; minute <= 12 * 60; minute += 15) { s.set(Date.parse("2026-11-27T00:00:00Z") + day * 86_400_000 + minute * 60_000); s.host.rhythm.ping("active"); }
    s.set(Date.parse("2026-12-03T10:00:00Z"));
    expect(s.host.promptLine()).toContain("usually");
    s.host.deck.view();
    expect(JSON.parse(readFileSync(join(s.dir, DECK_FILE), "utf8")).suggestion).toBeDefined();
    expect(s.host.forget()).toBe(true);
    expect(s.host.promptLine()).toBe("");
    expect(JSON.parse(readFileSync(join(s.dir, DECK_FILE), "utf8")).suggestion).toBeUndefined();
  });

  it("reports a failed save of the deck on forget", () => {
    const failing = { on: false };
    const s = habitHost(undefined, { writeFile: (path, data, mode) => { if (failing.on && path.endsWith(DECK_FILE)) throw new Error("disk full"); writeFileSync(path, data, mode); } });
    s.host.deck.view();
    expect(JSON.parse(readFileSync(join(s.dir, DECK_FILE), "utf8")).suggestion).toBeDefined();
    failing.on = true;
    expect(s.host.forget()).toBe(false);
    failing.on = false;
    s.host.start();
    expect(JSON.parse(readFileSync(join(s.dir, DECK_FILE), "utf8")).suggestion).toBeUndefined();
  });

  it("drops a saved suggestion at start when no first message is learned behind it", () => {
    const s = habitHost(undefined, { learn: false, deck: { version: 1, day: "2026-12-03", hidden: {}, suggestion: { day: "2026-12-03", botId: "bot-a", start: 540 } } });
    s.host.start();
    expect(JSON.parse(readFileSync(join(s.dir, DECK_FILE), "utf8")).suggestion).toBeUndefined();
  });

  it("keeps the 60 days once at start and every hour with an unref'd timer by default", () => {
    const ticks: Array<[() => void, number]> = [];
    const s = habitHost((fn, ms) => { ticks.push([fn, ms]); });
    s.host.rhythm.sent("bot-a", Date.parse("2026-08-01T09:00:00Z"));
    s.host.rhythm.flush();
    expect(JSON.parse(readFileSync(join(s.dir, RHYTHM_FILE), "utf8")).days.map((one: { day: string }) => one.day)).toContain("2026-08-01");
    s.host.start();
    expect(ticks.map(([, ms]) => ms)).toEqual([3_600_000]);
    expect(JSON.parse(readFileSync(join(s.dir, RHYTHM_FILE), "utf8")).days.map((one: { day: string }) => one.day)).not.toContain("2026-08-01");
    expect(() => habitHost().host.start()).not.toThrow();
  });
});
