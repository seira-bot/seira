import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startTeamRoster, TEAM_ROSTER_ADMIN_PATH, TEAM_ROSTER_EVERY_MS, TEAM_ROSTER_FIRST_MS, TEAM_ROSTER_MAX, TEAM_ROSTER_SOON_MS, teamRosterSignature, type TeamRosterOptions } from "./cloud-team-roster.ts";
import { SessionRegistry } from "./sessions.ts";
import { expectBothCloudSignedNames } from "./testing/cloud-signed-assert.ts";

const HOUR = 60 * 60_000, MINUTE = 60_000;
const ADA = { email: "ada@acme.test", role: "member" as const };
const ADMIN = "https://cloud.example.test";
const SECRET = "s".repeat(43);

let dir: string, clock: number, registry: SessionRegistry;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "seira-team-roster-"));
  clock = Date.UTC(2026, 10, 10, 9);
  registry = new SessionRegistry({ file: join(dir, "sessions.json"), now: () => clock });
});
afterEach(() => { registry.close(); rmSync(dir, { recursive: true, force: true }); });

/** A browser sign-in the Admin signed for a member (the join page's Open, a User's team home). */
function browserSession(member: { email: string; role: "owner" | "admin" | "member" } = ADA) {
  const { credential } = registry.openPairing({ scopes: ["client"], member, browser: true, owner: member.email });
  const paired = registry.exchange({ code: credential, browser: true, label: "Safari on Mac", source: "b" });
  if (!paired.ok) throw new Error(paired.error);
  return paired.token;
}
/** A code the member made from that session, redeemed by their phone. */
function phoneSession(token: string) {
  const session = registry.authenticate(token)!;
  const { code } = registry.openPairing({ scopes: ["client"], member: { email: session.email!, role: session.teamRole! }, memberCheckedAt: session.createdAt });
  const paired = registry.exchange({ code, label: "Ada's phone", source: "p" });
  if (!paired.ok) throw new Error(paired.error);
  return paired.token;
}

/** The Admin as the Team Cloud meets it: checks the signature, answers each address's role from `roster`. */
function admin(roster: Record<string, string | null>, options: { status?: number; down?: boolean; timers?: Array<{ run: () => void; ms: number }> } & Pick<TeamRosterOptions, "vouched" | "notInTeam" | "keyMakers"> & Partial<Pick<TeamRosterOptions, "sessions" | "log">> = {}) {
  const asked: string[][] = [];
  const fetchImpl = (async (url: string, init: RequestInit) => {
    if (options.down) throw new TypeError("fetch failed");
    expect(url).toBe(`${ADMIN}${TEAM_ROSTER_ADMIN_PATH}`);
    const headers = init.headers as Record<string, string>, body = String(init.body);
    expect(headers["x-omb-cloud-signature"]).toBe(`v1=${teamRosterSignature(SECRET, "cm-home", headers["x-omb-cloud-timestamp"]!, headers["x-omb-cloud-nonce"]!, body)}`);
    expectBothCloudSignedNames(headers);
    const emails = (JSON.parse(body) as { emails: string[] }).emails;
    asked.push(emails);
    if (options.status) return Response.json({ error: "no" }, { status: options.status });
    return Response.json({ members: Object.fromEntries(emails.map((email) => [email, roster[email] ?? null])) });
  }) as unknown as typeof fetch;
  const roster_ = startTeamRoster({ machineId: "cm-home", adminOrigin: ADMIN, secret: SECRET, sessions: options.sessions ?? registry, fetchImpl, now: () => clock, ...(options.log ? { log: options.log } : {}),
    ...(options.vouched ? { vouched: options.vouched } : {}), ...(options.notInTeam ? { notInTeam: options.notInTeam } : {}), ...(options.keyMakers ? { keyMakers: options.keyMakers } : {}),
    setTimer: (run, ms) => { options.timers?.push({ run, ms }); return {}; }, clearTimer: () => {} });
  return { check: roster_.check, soon: roster_.soon, asked };
}

describe("a Team Cloud's roster check", () => {
  it("signs as the Cloud service does", () => {
    // The same vector is pinned in the Cloud service's own tests.
    expect(teamRosterSignature(SECRET, "cm-test-home", "1792670400", "nonce-nonce-nonce-1", '{"v":1,"emails":["ada@acme.test"]}')).toBe("WvlpjOna5b6fkOkqkNZgLdv0c913uLp8ufS_2gFEI3Y");
  });

  it("asks for new sessions at most once in each TEAM_ROSTER_SOON_MS, however many sessions open one after another", async () => {
    const timers: Array<{ run: () => void; ms: number }> = [];
    const { soon, asked } = admin({ [ADA.email]: "member" }, { timers });
    timers.length = 0; // the first scheduled check
    browserSession();
    await soon();
    expect(asked, "the first new session asks at once").toEqual([[ADA.email]]);
    for (let one = 0; one < 20; one += 1) {
      clock += 100;
      browserSession({ email: `p${one}@acme.test`, role: "member" });
      await soon();
    }
    expect(asked, "no more asks inside the window").toHaveLength(1);
    expect(timers.map((timer) => timer.ms), "one check waits for the end of the window").toEqual([TEAM_ROSTER_SOON_MS - 100]);
    clock += TEAM_ROSTER_SOON_MS - 2_000;
    timers[0]!.run();
    await vi.waitFor(() => expect(asked).toHaveLength(2));
    expect(asked[1], "it asks about every session that opened meanwhile").toHaveLength(21);
    await soon();
    expect([asked.length, timers.length], "and the next window starts at that check").toEqual([2, 2]);
  });

  it("asks again once a running check ends when a check is asked for meanwhile, so a session opened during it is asked about", async () => {
    const { check, asked } = admin({ [ADA.email]: "member", "ben@acme.test": "admin" });
    browserSession();
    const running = check();
    browserSession({ email: "ben@acme.test", role: "admin" });
    const next = check();
    void check(); // a third ask meanwhile adds no third check
    await running;
    await next;
    expect(asked).toEqual([[ADA.email], [ADA.email, "ben@acme.test"]]);
  });

  it("keeps a member's browser and phone signed in while they use them, with no desktop pairing again, and across a restart", async () => {
    const browser = browserSession(), phone = phoneSession(browser);
    const started = clock;
    const { check, asked } = admin({ [ADA.email]: "member" });
    // Used through the first hour: each check keeps both another hour from their last use.
    for (let minute = 5; minute <= 55; minute += 5) {
      clock = started + minute * MINUTE;
      registry.authenticate(browser); registry.authenticate(phone);
      await check();
    }
    expect(asked.every((emails) => emails.length === 1 && emails[0] === ADA.email)).toBe(true);
    expect(registry.authenticate(browser)?.expiresAt).toBeGreaterThan(started + HOUR);
    registry.close();
    registry = new SessionRegistry({ file: join(dir, "sessions.json"), now: () => clock });
    clock = started + HOUR + 10 * MINUTE;
    expect(registry.authenticate(browser), "past the first hour, kept by the Admin's word").not.toBeNull();
    expect(registry.authenticate(phone)).not.toBeNull();
  });

  it("one person, two sessions, one left idle (a shared computer): the idle one ends within the hour of its last use, the one in use is kept", async () => {
    const idle = browserSession(), active = browserSession();
    const opened = clock;
    const { check } = admin({ [ADA.email]: "member" });
    for (let minute = 5; minute <= 120; minute += 5) {
      clock = opened + minute * MINUTE;
      registry.authenticate(active);
      await check();
    }
    clock = opened + HOUR;
    expect(registry.authenticate(idle), "never used after it opened: it ends at its hour").toBeNull();
    clock = opened + 2 * HOUR;
    expect(registry.authenticate(active)).not.toBeNull();
    // The active one, left alone now: it too ends within the hour of its last use.
    const lastUse = clock;
    for (let minute = 5; minute <= 65; minute += 5) { clock = lastUse + minute * MINUTE; await check(); }
    expect(registry.authenticate(active)).toBeNull();
  });

  it("asks nothing about a session nobody used in the last hour, and lets it end", async () => {
    const browser = browserSession();
    const { check, asked } = admin({ [ADA.email]: "member" });
    // Used once, then kept by the checks while that use is within the hour; never past an hour from it.
    clock += 2 * MINUTE;
    registry.authenticate(browser);
    const used = clock;
    clock = used + 30 * MINUTE;
    await check();
    expect(asked).toEqual([[ADA.email]]);
    const end = registry.list()[0]!.expiresAt;
    expect(end).toBeLessThanOrEqual(used + HOUR);
    asked.length = 0;
    clock = used + HOUR + 1;
    await check();
    expect(asked, "its last use is over an hour ago: not asked about").toEqual([]);
    expect(registry.list()).toEqual([]);
  });

  it("signs someone out at the next check when the Admin no longer lists them, ends sessions at a role they no longer have, and never upgrades one", async () => {
    const ada = browserSession(), ben = browserSession({ email: "ben@acme.test", role: "admin" }), cleo = browserSession({ email: "cleo@acme.test", role: "member" });
    const { check } = admin({ [ADA.email]: null, "ben@acme.test": "member", "cleo@acme.test": "admin" });
    clock += 5 * MINUTE;
    registry.authenticate(ada); registry.authenticate(ben); registry.authenticate(cleo);
    await check();
    expect(registry.authenticate(ada), "removed: out at the first check, not when the session nears its end").toBeNull();
    expect(registry.authenticate(ben), "an Admin made a User: their admin session ends").toBeNull();
    expect(registry.authenticate(cleo), "a User made an Admin: the member session ends rather than gaining admin").toBeNull();
    expect(registry.list().some((session) => session.scopes.includes("admin"))).toBe(false);
  });

  it("tells the team directory each role the Admin reports, and names each address it says is not in the team", async () => {
    const ada = browserSession(), ben = browserSession({ email: "ben@acme.test", role: "admin" });
    const vouched: Array<[string, string]> = [], gone: string[] = [];
    const { check } = admin({ [ADA.email]: null, "ben@acme.test": "member" }, { vouched: (email, role) => vouched.push([email, role]), notInTeam: (email) => gone.push(email) });
    clock += 5 * MINUTE;
    registry.authenticate(ada); registry.authenticate(ben);
    await check();
    expect(vouched, "the demoted Admin's new role reaches the directory").toEqual([["ben@acme.test", "member"]]);
    expect(gone).toEqual([ADA.email]);
  });

  it("asks about the makers of keys that still work, in a request of their own, with no session at all", async () => {
    const vouched: Array<[string, string]> = [], gone: string[] = [];
    const { check, asked } = admin({ "ben@acme.test": "member" }, { keyMakers: () => ["Ben@acme.test", "cy@acme.test"], vouched: (email, role) => vouched.push([email, role]), notInTeam: (email) => gone.push(email) });
    await check();
    expect(asked).toEqual([["ben@acme.test", "cy@acme.test"]]);
    expect(vouched).toEqual([["ben@acme.test", "member"]]);
    expect(gone).toEqual(["cy@acme.test"]);
  });

  it("asks once about a key maker who also has a session, and asks about every maker in turn when there are many", async () => {
    const ada = browserSession();
    const many = Array.from({ length: TEAM_ROSTER_MAX + 20 }, (_, index) => `m${index}@acme.test`);
    const { check, asked } = admin({ [ADA.email]: "member" }, { keyMakers: () => [ADA.email, ...many] });
    clock += 5 * MINUTE;
    registry.authenticate(ada);
    await check();
    expect(asked[0]).toEqual([ADA.email]);
    expect(asked[1]).toHaveLength(TEAM_ROSTER_MAX);
    expect(asked.flat().filter((email) => email === ADA.email)).toHaveLength(1);
    await check();
    expect(new Set(asked.slice(1).flat().filter((email) => email !== ADA.email)), "two checks reach every maker").toEqual(new Set(many));
  });

  it("applies the Admin's word to every address when a step fails: the next step and the next address still run", async () => {
    const vouched: string[] = [], gone: string[] = [], revoked: string[] = [], logs: string[] = [];
    const sessions = {
      membersToVouch: () => [ADA.email, "ben@acme.test", "cy@acme.test"],
      vouchMember: () => { throw new Error("sessions.json not written"); },
      revokeMember: (email: string) => { revoked.push(email); throw new Error("sessions.json not written"); },
    };
    const { check } = admin({ "cy@acme.test": "member" }, { sessions, log: (line) => logs.push(line),
      notInTeam: (email) => { gone.push(email); if (email === ADA.email) throw new Error("team-people.json not written"); },
      vouched: (email) => { vouched.push(email); } });
    await check();
    expect(gone).toEqual([ADA.email, "ben@acme.test"]);
    expect(revoked, "the sessions still end after the directory fails").toEqual([ADA.email, "ben@acme.test"]);
    expect(vouched).toEqual(["cy@acme.test"]);
    expect(logs.filter((line) => line.includes("could not apply the Admin's answer"))).toHaveLength(4);
  });

  it("still asks about the key makers when the sessions cannot be listed, and about the sessions when the makers cannot", async () => {
    const gone: string[] = [], logs: string[] = [];
    const broken = { membersToVouch: () => { throw new Error("sessions.json unreadable"); }, vouchMember: () => {}, revokeMember: () => 0 };
    const first = admin({}, { sessions: broken, log: (line) => logs.push(line), keyMakers: () => ["cy@acme.test"], notInTeam: (email) => gone.push(email) });
    await first.check();
    expect(first.asked).toEqual([["cy@acme.test"]]);
    expect(gone).toEqual(["cy@acme.test"]);
    const ada = browserSession();
    clock += 5 * MINUTE;
    registry.authenticate(ada);
    const second = admin({}, { log: (line) => logs.push(line), keyMakers: () => { throw new Error("bot-api.json unreadable"); }, notInTeam: (email) => gone.push(email) });
    await second.check();
    expect(second.asked).toEqual([[ADA.email]]);
    expect(registry.authenticate(ada)).toBeNull();
    expect(logs.filter((line) => line.includes("could not list whom to ask about"))).toHaveLength(2);
  });

  it("checks one minute after a start, then every five minutes", () => {
    const delays: number[] = [], runs: Array<() => void> = [];
    const roster = startTeamRoster({ machineId: "cm-home", adminOrigin: ADMIN, secret: SECRET, sessions: registry, random: () => 0, fetchImpl: (async () => Response.json({ members: {} })) as unknown as typeof fetch,
      setTimer: (next, ms) => { delays.push(ms); runs.push(next); return {}; }, clearTimer: () => {} });
    expect(delays).toEqual([TEAM_ROSTER_FIRST_MS]);
    runs[0]!();
    return new Promise<void>((resolve) => setTimeout(() => { expect(delays).toEqual([TEAM_ROSTER_FIRST_MS, TEAM_ROSTER_EVERY_MS]); roster.stop(); resolve(); }, 10));
  });

  it("tells the directory nothing when the Admin cannot answer", async () => {
    browserSession();
    const vouched: string[] = [], gone: string[] = [];
    const { check } = admin({}, { down: true, vouched: (email) => vouched.push(email), notInTeam: (email) => gone.push(email) });
    await check();
    expect([vouched, gone]).toEqual([[], []]);
  });

  it("never keeps a script's token or a move-in sign-in alive", async () => {
    const issued = registry.issueMoveIn({ label: "Moving a bot in", email: ADA.email, teamRole: "member", bot: "bot-1" });
    const before = registry.list().find((session) => session.id === issued.session.id)!.expiresAt;
    const { check, asked } = admin({ [ADA.email]: "member" });
    clock += 5 * MINUTE;
    registry.authenticate(issued.token);
    await check();
    expect(asked).toEqual([]);
    expect(registry.list().find((session) => session.id === issued.session.id)?.expiresAt).toBe(before);
  });

  it("no answer, a refusal or an older Admin changes nothing: sessions end within the hour, as before", async () => {
    for (const options of [{ down: true }, { status: 404 }, { status: 401 }, { status: 503 }]) {
      const browser = browserSession(), opened = clock;
      const { check } = admin({ [ADA.email]: "member" }, options);
      clock += 45 * MINUTE;
      registry.authenticate(browser);
      await check();
      expect(registry.authenticate(browser)?.expiresAt).toBe(opened + HOUR);
      clock = opened + HOUR;
      expect(registry.authenticate(browser)).toBeNull();
    }
  });
});

describe("a removal the disk cannot write yet", () => {
  let store = "", own: SessionRegistry | null = null;
  /** A disk that refuses writes: the folder moves away and a plain file takes its place. */
  const block = () => { renameSync(store, `${store}.away`); writeFileSync(store, ""); };
  const unblock = () => { rmSync(store); renameSync(`${store}.away`, store); };
  beforeEach(() => {
    store = join(dir, "own");
    mkdirSync(store);
    own = new SessionRegistry({ file: join(store, "sessions.json"), now: () => clock });
  });
  afterEach(() => {
    if (existsSync(`${store}.away`)) unblock();
    own?.close();
    own = null;
  });
  const signIn = () => {
    const { code } = own!.openPairing({ scopes: ["client"], member: ADA, device: "computer" });
    const paired = own!.exchange({ code, label: "Desktop", source: "a" });
    if (!paired.ok) throw new Error(paired.error);
    return paired.token;
  };
  const inFile = () => (JSON.parse(readFileSync(join(store, "sessions.json"), "utf8")) as { sessions: Array<{ email?: string }> }).sessions.filter((session) => session.email === ADA.email).length;

  it("ends every session at once, asks the Admin again at each check, and writes the removal when the disk is back", async () => {
    const desktop = signIn(), laptop = signIn();
    const { check, asked } = admin({}, { sessions: own! });
    block();
    clock += 5 * MINUTE;
    await check();
    expect([own!.authenticate(desktop), own!.authenticate(laptop)], "both end, not only the first").toEqual([null, null]);
    clock += 5 * MINUTE;
    await check();
    expect(asked, "no session is left to name Ada, so the retry asks").toEqual([[ADA.email], [ADA.email]]);
    unblock();
    expect(inFile(), "nothing is written yet").toBe(2);
    clock += 5 * MINUTE;
    await check();
    expect(asked).toHaveLength(3);
    expect(inFile()).toBe(0);
    clock += 5 * MINUTE;
    await check();
    expect(asked, "written: nothing is left to ask about").toHaveLength(3);
  });

  it("keeps the new session of someone the Admin adds back before the removal is written", async () => {
    const roster: Record<string, string | null> = {};
    signIn();
    const { check, asked } = admin(roster, { sessions: own! });
    block();
    clock += 5 * MINUTE;
    await check();
    unblock();
    roster[ADA.email] = "member";
    const again = signIn();
    clock += 5 * MINUTE;
    own!.authenticate(again);
    await check();
    expect(asked, "asked once, as a person with a session: the Admin's answer decides").toEqual([[ADA.email], [ADA.email]]);
    expect(own!.authenticate(again)).not.toBeNull();
    expect(inFile()).toBe(1);
    clock += 5 * MINUTE;
    own!.authenticate(again);
    await check();
    expect(asked).toHaveLength(3);
    expect(own!.authenticate(again)).not.toBeNull();
  });
});

describe("why a session ended", () => {
  it("remembers, by digest, the sessions of someone no longer in the team; a role change or an ended session is no such thing", async () => {
    const ada = browserSession(), ben = browserSession({ email: "ben@acme.test", role: "admin" });
    registry.revokeMember(ADA.email);
    registry.revokeMember("ben@acme.test", "member");
    expect(registry.leftTeam(ada)).toBe(true);
    expect(registry.leftTeam(ben)).toBe(false);
    expect(registry.leftTeam("seira_sess_" + "y".repeat(43))).toBe(false);
    clock += 25 * HOUR;
    expect(registry.leftTeam(ada), "said for a day").toBe(false);
  });
});
