import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { MACHINE_MINTER } from "../bot-api-host.ts";
import { BotApiManager } from "../bot-api.ts";
import { cloudPairingSignature, createCloudPairing } from "../cloud-home.ts";
import { startTeamRoster, TEAM_ROSTER_EVERY_MS, TEAM_ROSTER_SOON_MS } from "../cloud-team-roster.ts";
import { SessionRegistry } from "../sessions.ts";
import { createTeamPeople } from "../team-people.ts";
import { KEY_MAKER_WORD_MS, keyMakerAddresses, keyMakerMay, keyMakerRoster, type KeyMakerAnswer, type KeyMakerPerson } from "./key-maker.ts";

const NOW = Date.UTC(2026, 11, 3, 9);
const keyOf = (email: string) => `p_${email.split("@")[0]}`;
const OLIVE: KeyMakerPerson = { email: "olive@acme.test", role: "owner", lastSeenAt: NOW };
const ALI: KeyMakerPerson = { email: "ali@acme.test", role: "admin", lastSeenAt: NOW };
const ADA: KeyMakerPerson = { email: "ada@acme.test", role: "member", lastSeenAt: NOW };
const SECRET = "S".repeat(43), TEAM = { id: "team-1", name: "Acme" };

/** By default the Admin's roster answer in this run names each person in `people` at their role, at NOW. */
function check(people: readonly KeyMakerPerson[] | null | (() => never), options: { team?: boolean; edits?: Record<string, string[]>; now?: number; answers?: Record<string, KeyMakerAnswer> } = {}) {
  const edits = options.edits ?? { "ada@acme.test": ["scout"] };
  const answers = options.answers ?? Object.fromEntries((typeof people === "function" ? [] : people ?? []).map((one) => [keyOf(one.email), { role: one.role, at: NOW }]));
  return keyMakerMay({ team: options.team ?? true, keyOf, people: typeof people === "function" ? people : () => people,
    memberEdits: (email, botId) => edits[email]?.includes(botId) ?? false, now: () => options.now ?? NOW, answer: (mintedBy) => answers[mintedBy] });
}

describe("the maker of a Bot API key on a Team Cloud", () => {
  it("changes nothing off a team", () => {
    expect(check(null, { team: false })("scout", undefined)).toBe(true);
    expect(check(null, { team: false })("scout", "p_nobody")).toBe(true);
  });

  it("keeps a key made from the machine itself", () => {
    expect(check([])("scout", MACHINE_MINTER)).toBe(true);
  });

  it("refuses a key with no maker", () => {
    expect(check([OLIVE, ADA])("scout", undefined)).toBe(false);
  });

  it("refuses a maker the team directory does not name, even with a roster answer", () => {
    expect(check([OLIVE, ADA], { answers: { p_mallory: { role: "admin", at: NOW } } })("scout", "p_mallory")).toBe(false);
  });

  it("refuses a maker who left", () => {
    expect(check([OLIVE, { ...ADA, leftAt: 1 }])("scout", "p_ada")).toBe(false);
    expect(check([{ ...ALI, leftAt: 1 }])("scout", "p_ali")).toBe(false);
  });

  it("keeps the keys of the Owner and an Admin for every bot", () => {
    expect(check([OLIVE, ALI])("ledger", "p_olive")).toBe(true);
    expect(check([OLIVE, ALI])("ledger", "p_ali")).toBe(true);
  });

  it("keeps a member's key only for a bot they may edit now", () => {
    expect(check([ADA])("scout", "p_ada")).toBe(true);
    expect(check([ADA])("ledger", "p_ada")).toBe(false);
  });

  it("follows the role of the Admin's roster answer, never the directory's: a demoted Admin keeps only the bots they may edit", () => {
    const answers = { p_ali: { role: "member" as const, at: NOW } };
    expect(check([ALI], { edits: {}, answers })("ledger", "p_ali"), "the directory still says Admin").toBe(false);
    expect(check([ALI], { edits: { "ali@acme.test": ["ledger"] }, answers })("ledger", "p_ali")).toBe(true);
    expect(check([{ ...ALI, role: "member" }], { edits: {}, answers: { p_ali: { role: "admin", at: NOW } } })("ledger", "p_ali")).toBe(true);
  });

  it("refuses every maker when there is no directory or it cannot be read", () => {
    const answers = { p_olive: { role: "owner" as const, at: NOW } };
    expect(check(null, { answers })("scout", "p_olive")).toBe(false);
    expect(check(() => { throw new Error("unreadable"); }, { answers })("scout", "p_olive")).toBe(false);
  });

  it("refuses when the edit check fails", () => {
    const may = keyMakerMay({ team: true, keyOf, people: () => [ADA], memberEdits: () => { throw new Error("broken"); }, now: () => NOW, answer: () => ({ role: "member", at: NOW }) });
    expect(may("scout", "p_ada")).toBe(false);
  });

  it("refuses a maker whose last roster answer is older than a day, whatever the directory says, until the Admin answers again", () => {
    expect(check([OLIVE], { now: NOW + KEY_MAKER_WORD_MS })("scout", "p_olive")).toBe(true);
    expect(check([OLIVE], { now: NOW + KEY_MAKER_WORD_MS + 1 })("scout", "p_olive")).toBe(false);
    const fresh = { ...OLIVE, lastSeenAt: NOW + KEY_MAKER_WORD_MS };
    expect(check([fresh], { now: NOW + KEY_MAKER_WORD_MS + 1, answers: { p_olive: { role: "owner", at: NOW } } })("scout", "p_olive"), "a newer directory entry").toBe(false);
    expect(check([OLIVE], { now: NOW + KEY_MAKER_WORD_MS + 1, answers: { p_olive: { role: "owner", at: NOW + KEY_MAKER_WORD_MS } } })("scout", "p_olive")).toBe(true);
  });

  it("refuses a maker with no roster answer in this run, while the directory still names them", () => {
    const may = keyMakerMay({ team: true, keyOf, people: () => [OLIVE, ADA], memberEdits: () => true, now: () => NOW, answer: (mintedBy) => (mintedBy === keyOf(ADA.email) ? undefined : { role: "owner", at: NOW }) });
    expect(may("scout", keyOf(ADA.email))).toBe(false);
    expect(may("scout", keyOf(OLIVE.email))).toBe(true);
  });

  it("holds a removal in memory until the directory and the keys are both written, and runs every step", () => {
    const revoked: string[] = [], seen: string[] = [], logs: string[] = [];
    let leftFails = true, revokeFails = true;
    const word = keyMakerRoster({ people: { seen: (email) => { seen.push(email); }, everyone: () => [] }, keyOf,
      keys: { makers: () => [], revokeMintedBy: (person) => { revoked.push(person); if (revokeFails) throw new Error("keys not written"); } },
      left: () => !leftFails, log: (line) => logs.push(line) });
    expect(() => word.notInTeam(ADA.email)).toThrow("the team directory could not be saved");
    expect(revoked, "the keys are still switched off after the directory fails").toEqual([keyOf(ADA.email)]);
    expect(!word.answer(keyOf(ADA.email))).toBe(true);
    expect(word.keyMakers(), "the roster check asks the Admin about it again").toEqual([ADA.email]);
    leftFails = false;
    word.leave(ADA.email);
    expect(logs, "a member-left notice never throws").toHaveLength(1);
    expect(!word.answer(keyOf(ADA.email))).toBe(true);
    revokeFails = false;
    word.notInTeam(ADA.email);
    expect([!word.answer(keyOf(ADA.email)), word.keyMakers()], "written: the directory says it now, and the Admin has not named her since").toEqual([true, []]);
    leftFails = true;
    expect(() => word.notInTeam(ALI.email)).toThrow();
    word.vouched(ALI.email, "admin");
    expect([!word.answer(keyOf(ALI.email)), word.keyMakers()], "the Admin names them in the team again").toEqual([false, []]);
    expect(seen).toEqual([ALI.email]);
  });

  it("refuses every maker after a start until the Admin names them in the team, and again once it removes them", () => {
    const word = keyMakerRoster({ people: { seen: () => {}, everyone: () => [] }, keyOf, keys: { makers: () => [], revokeMintedBy: () => [] }, left: () => true, now: () => NOW });
    expect(!word.answer(keyOf(ALI.email)), "the saved directory alone").toBe(true);
    word.vouched(ALI.email, "admin");
    expect(word.answer(keyOf(ALI.email)), "the role and the time of the answer").toEqual({ role: "admin", at: NOW });
    expect([!word.answer(keyOf(ALI.email)), !word.answer(keyOf(OLIVE.email))]).toEqual([false, true]);
    word.notInTeam(ALI.email);
    expect(!word.answer(keyOf(ALI.email)), "a written removal").toBe(true);
    word.close();
    expect(!word.answer(keyOf(ALI.email))).toBe(true);
  });

  it("names for the roster check each maker of a key that still works, never one who left or made no key", () => {
    expect(keyMakerAddresses([OLIVE, ALI, { ...ADA, leftAt: 1 }], keyOf, ["p_ali", "p_ada", "p_mallory"])).toEqual(["ali@acme.test"]);
  });
});

describe("a key maker's authority over time, with no session", () => {
  let dir = "", clock = NOW;
  const FOLDERS = ["people", "keys", "sessions"], registries: SessionRegistry[] = [];
  /** A disk that refuses writes to one folder: the folder moves away and a plain file takes its place. */
  const block = (name: string) => { renameSync(join(dir, name), join(dir, `${name}.away`)); writeFileSync(join(dir, name), ""); };
  const unblock = (name: string) => { rmSync(join(dir, name)); renameSync(join(dir, `${name}.away`), join(dir, name)); };
  beforeEach(() => { dir = mkdtempSync(join(tmpdir(), "seira-key-maker-")); clock = NOW; });
  afterEach(() => {
    for (const name of FOLDERS) if (existsSync(join(dir, `${name}.away`))) unblock(name);
    // The newest first: an older one is a start the test treats as crashed, and its marker is gone by then.
    for (const registry of registries.splice(0).reverse()) { try { registry.close(); } catch { /* a crashed start */ } }
    rmSync(dir, { recursive: true, force: true });
  });

  /** The server's wiring with its real files: the team directory, the keys, the sessions, the roster check and the check at each call. */
  function team(roster: Record<string, string | null>) {
    for (const name of FOLDERS) if (!existsSync(join(dir, name))) mkdirSync(join(dir, name));
    const people = createTeamPeople(join(dir, "people"), () => clock), keys = new BotApiManager({ file: join(dir, "keys", "bot-api.json"), now: () => clock });
    const sessions = new SessionRegistry({ file: join(dir, "sessions", "sessions.json"), now: () => clock });
    registries.push(sessions);
    const asked: string[][] = [];
    let down = false;
    const fetchImpl = (async (_url: string, init: RequestInit) => {
      if (down) throw new TypeError("fetch failed");
      const emails = (JSON.parse(String(init.body)) as { emails: string[] }).emails;
      asked.push(emails);
      return Response.json({ members: Object.fromEntries(emails.map((email) => [email, roster[email] ?? null])) });
    }) as unknown as typeof fetch;
    const word = keyMakerRoster({ people, keyOf, keys, left: (email) => people.left(email), now: () => clock });
    // As host/team-owners.ts: each team session writes its person and role into the directory.
    sessions.onSessionIssued((session) => { if (session.membershipAuthority === "team" && session.email && session.teamRole) people.seen(session.email, session.teamRole); });
    // The signed clock follows the test clock, so moving it is not a clock break (cloud-home.ts createClockAnchor).
    const pairing = createCloudPairing({ secret: SECRET, sessions, team: TEAM, now: () => clock, monoNow: () => clock, startedAt: clock - 3600_000, startedMono: clock - 3600_000 });
    const { check, soon } = startTeamRoster({ machineId: "cm-home", adminOrigin: "https://cloud.example.test", secret: "s".repeat(43), fetchImpl, now: () => clock, setTimer: () => ({}), clearTimer: () => {},
      sessions, vouched: word.vouched, notInTeam: word.notInTeam, keyMakers: word.keyMakers });
    const may = keyMakerMay({ team: true, keyOf, people: () => people.everyone(), memberEdits: (email, botId) => email === ADA.email && botId === "scout", now: () => clock, answer: word.answer });
    /** A pairing request the Admin signs now for this member, kept as sent so that a test can send it again. */
    const adminSigns = (member: KeyMakerPerson) => {
      const body = Buffer.from(JSON.stringify({ team: TEAM, member: { email: member.email, role: member.role } }));
      const timestamp = String(Math.floor(clock / 1000)), nonce = randomBytes(18).toString("base64url");
      return { timestamp, nonce, signature: `v1=${cloudPairingSignature(SECRET, timestamp, nonce, body)}`, body };
    };
    /** The request as the Cloud's pairing route takes it, redeemed into a session: its token, or null when refused. */
    const pair = (request: ReturnType<typeof adminSigns>) => {
      const opened = pairing.handle({ ...request, source: "198.51.100.7" });
      const paired = opened.status === 200 ? sessions.exchange({ code: String(opened.body.code), label: "Desktop", source: "a" }) : null;
      return paired?.ok ? paired.token : null;
    };
    /** A team session for this member, as a pairing opens one. */
    const signIn = (member: KeyMakerPerson) => {
      const { code } = sessions.openPairing({ scopes: ["client"], member: { email: member.email, role: member.role }, device: "computer" });
      const paired = sessions.exchange({ code, label: "Desktop", source: "a" });
      if (!paired.ok) throw new Error(paired.error);
      return paired.token;
    };
    return { people, keys, sessions, word, check, soon, may, asked, signIn, adminSigns, pair, setDown: (value: boolean) => { down = value; } };
  }

  it("follows a role change the Admin reports for a maker who has no session", async () => {
    const roster: Record<string, string | null> = { [ALI.email]: "admin" };
    const { people, keys, check, may, asked } = team(roster);
    people.seen(ALI.email, "admin");
    const { key } = keys.enable("ledger", keyOf(ALI.email));
    expect(may("ledger", keyOf(ALI.email)), "not before the Admin names him since this start").toBe(false);
    await check();
    expect(may("ledger", keyOf(ALI.email))).toBe(true);
    roster[ALI.email] = "member";
    clock += TEAM_ROSTER_EVERY_MS;
    await check();
    expect(asked).toEqual([[ALI.email], [ALI.email]]);
    expect(people.everyone().find((one) => one.email === ALI.email)?.role).toBe("member");
    expect(may("ledger", keyOf(ALI.email)), "a member who may not edit the bot").toBe(false);
    expect(keys.authorize("ledger", key), "the key stays, so a grant later can bring it back").toBe(true);
  });

  it("records a removal the Admin reports, and switches off the keys the person made", async () => {
    const roster: Record<string, string | null> = { [ADA.email]: "member" };
    const { people, keys, check, may } = team(roster);
    people.seen(ADA.email, "member");
    const { key } = keys.enable("scout", keyOf(ADA.email));
    await check();
    expect(may("scout", keyOf(ADA.email))).toBe(true);
    roster[ADA.email] = null;
    clock += TEAM_ROSTER_EVERY_MS;
    await check();
    expect(people.gone(ADA.email)).toBe(true);
    expect(keys.authorize("scout", key)).toBe(false);
    expect(may("scout", keyOf(ADA.email))).toBe(false);
    expect(createTeamPeople(join(dir, "people")).gone(ADA.email), "kept across a restart").toBe(true);
  });

  it("ends every session and key of a removed member when nothing can be written, asks again, and writes it all when the disk is back", async () => {
    const { people, keys, sessions, check, may, asked, signIn } = team({ [ALI.email]: "member" });
    people.seen(ALI.email, "admin");
    people.seen(ADA.email, "member");
    const desktop = signIn(ADA), laptop = signIn(ADA);
    const scout = keys.enable("scout", keyOf(ADA.email)).key, ledger = keys.enable("ledger", keyOf(ADA.email)).key;
    keys.enable("atlas", keyOf(ALI.email));
    const keyFile = join(dir, "keys", "bot-api.json");
    const sessionsInFile = () => (JSON.parse(readFileSync(join(dir, "sessions", "sessions.json"), "utf8")) as { sessions: Array<{ email?: string }> }).sessions.filter((one) => one.email === ADA.email).length;
    for (const name of FOLDERS) block(name);
    clock += TEAM_ROSTER_EVERY_MS;
    await check();
    expect(asked, "Ada as a person with a session, then Ali as a key maker").toEqual([[ADA.email], [ALI.email]]);
    expect([sessions.authenticate(desktop), sessions.authenticate(laptop)], "every session ends, not only the first").toEqual([null, null]);
    expect([keys.authorize("scout", scout), keys.authorize("ledger", ledger)], "every key stops, not only the first").toEqual([false, false]);
    expect(may("scout", keyOf(ADA.email))).toBe(false);
    expect(people.everyone().find((one) => one.email === ALI.email)?.role, "the next address after the failures").toBe("member");
    clock += TEAM_ROSTER_EVERY_MS;
    await check();
    expect(asked.slice(2), "nothing is written, so the Admin is asked about Ada again").toEqual([[ADA.email], [ALI.email]]);
    for (const name of FOLDERS) unblock(name);
    // What a restart now would read: the files from before the removal.
    expect(createTeamPeople(join(dir, "people")).gone(ADA.email)).toBe(false);
    expect(new BotApiManager({ file: keyFile }).authorize("scout", scout)).toBe(true);
    expect(sessionsInFile()).toBe(2);
    clock += TEAM_ROSTER_EVERY_MS;
    await check();
    expect(asked[4]).toEqual([ADA.email]);
    expect(createTeamPeople(join(dir, "people")).gone(ADA.email), "written").toBe(true);
    const reread = new BotApiManager({ file: keyFile });
    expect([reread.authorize("scout", scout), reread.authorize("ledger", ledger)]).toEqual([false, false]);
    expect(sessionsInFile()).toBe(0);
    expect(may("scout", keyOf(ADA.email)), "the directory now says Ada left").toBe(false);
    clock += TEAM_ROSTER_EVERY_MS;
    const before = asked.length;
    await check();
    expect(asked.slice(before).flat(), "nothing is left to write").not.toContain(ADA.email);
  });

  it.each(["a crash", "a clean stop"])("holds a removal that is not written across a restart after %s, until the Admin's new word is written", async (stop) => {
    const before = team({ [ALI.email]: "admin" });
    before.people.seen(ALI.email, "admin");
    before.people.seen(ADA.email, "member");
    const desktop = before.signIn(ADA);
    const scout = before.keys.enable("scout", keyOf(ADA.email)).key, atlas = before.keys.enable("atlas", keyOf(ALI.email)).key;
    for (const name of FOLDERS) block(name);
    clock += TEAM_ROSTER_EVERY_MS;
    await before.check();
    expect(before.may("scout", keyOf(ADA.email))).toBe(false);
    if (stop === "a clean stop") {
      before.word.close();
      expect(() => before.sessions.close(), "the sessions cannot be written either").toThrow();
    }
    for (const name of FOLDERS) unblock(name);
    clock += 60_000;
    // The next start reads the files from before the removal.
    const after = team({ [ALI.email]: "admin" });
    expect([after.keys.authorize("scout", scout), after.people.gone(ADA.email)], "the saved files are the old ones").toEqual([true, false]);
    expect(after.sessions.authenticate(desktop), "Ada's session does not come back").toBeNull();
    expect(after.may("scout", keyOf(ADA.email)), "nor does her key").toBe(false);
    expect(after.may("atlas", keyOf(ALI.email)), "no maker's key works until the Admin names them again").toBe(false);
    clock += TEAM_ROSTER_EVERY_MS;
    await after.check();
    expect(after.asked.map((emails) => [...emails].sort()), "the key makers, with no session left").toEqual([[ADA.email, ALI.email].sort()]);
    expect([after.may("atlas", keyOf(ALI.email)), after.keys.authorize("atlas", atlas)]).toEqual([true, true]);
    expect(after.may("scout", keyOf(ADA.email))).toBe(false);
    expect(createTeamPeople(join(dir, "people")).gone(ADA.email), "written now").toBe(true);
    expect(new BotApiManager({ file: join(dir, "keys", "bot-api.json") }).authorize("scout", scout)).toBe(false);
  });

  it("waits for the Admin's word after every start, even after a clean stop with everything written", async () => {
    const first = team({ [ALI.email]: "admin" });
    first.people.seen(ALI.email, "admin");
    first.keys.enable("atlas", keyOf(ALI.email));
    await first.check();
    expect(first.may("atlas", keyOf(ALI.email))).toBe(true);
    first.word.close();
    first.sessions.close();
    clock += 60_000;
    const second = team({ [ALI.email]: "admin" });
    expect(second.may("atlas", keyOf(ALI.email)), "the saved files and the Admin's word in the last run").toBe(false);
    second.setDown(true);
    await second.check();
    expect(second.may("atlas", keyOf(ALI.email)), "no answer from the Admin in this run").toBe(false);
    second.setDown(false);
    await second.check();
    expect([second.asked, second.may("atlas", keyOf(ALI.email))]).toEqual([[[ALI.email]], true]);
  });

  it.each(["a crash", "a clean stop"])("trusts nothing saved after a run whose disk failed after its start, then %s", async (stop) => {
    const first = team({});
    first.people.seen(ALI.email, "admin");
    first.people.seen(ADA.email, "member");
    const scout = first.keys.enable("scout", keyOf(ADA.email)).key;
    first.keys.enable("atlas", keyOf(ALI.email));
    first.word.close();
    first.sessions.close();
    const second = team({ [ALI.email]: "admin" });
    // The team directory and the keys cannot be written for the rest of this run; the sessions can.
    block("people");
    block("keys");
    clock += TEAM_ROSTER_EVERY_MS;
    await second.check();
    expect([second.may("scout", keyOf(ADA.email)), second.may("atlas", keyOf(ALI.email))], "Ada's removal holds in memory").toEqual([false, true]);
    if (stop === "a clean stop") {
      second.word.close();
      second.sessions.close();
    }
    unblock("people");
    unblock("keys");
    const third = team({ [ALI.email]: "admin" });
    expect([third.people.gone(ADA.email), third.keys.authorize("scout", scout)], "the saved files do not hold the removal").toEqual([false, true]);
    expect([third.may("scout", keyOf(ADA.email)), third.may("atlas", keyOf(ALI.email))], "nothing saved restores a key").toEqual([false, false]);
    clock += TEAM_ROSTER_EVERY_MS;
    await third.check();
    expect([third.may("scout", keyOf(ADA.email)), third.may("atlas", keyOf(ALI.email))]).toEqual([false, true]);
    expect([createTeamPeople(join(dir, "people")).gone(ADA.email), new BotApiManager({ file: join(dir, "keys", "bot-api.json") }).authorize("scout", scout)], "written now").toEqual([true, false]);
  });

  it("takes the Admin's word only from a roster answer in this run, never from a pairing in the next run before the roster answer", async () => {
    const roster: Record<string, string | null> = { [ADA.email]: "member", [ALI.email]: "admin" };
    const first = team(roster);
    first.people.seen(ADA.email, "member");
    first.people.seen(ALI.email, "admin");
    const scout = first.keys.enable("scout", keyOf(ADA.email)).key, atlas = first.keys.enable("atlas", keyOf(ALI.email)).key;
    const taken = first.adminSigns(ADA);
    expect(first.pair(taken), "a pairing the Admin signed").toBeTruthy();
    expect(first.may("scout", keyOf(ADA.email)), "is no word about keys").toBe(false);
    await first.check();
    expect([first.may("scout", keyOf(ADA.email)), first.may("atlas", keyOf(ALI.email))]).toEqual([true, true]);
    // The Admin removes Ada. This run stops before it hears of that.
    roster[ADA.email] = null;
    first.word.close();
    first.sessions.close();
    clock += 60_000;
    const second = team(roster);
    let asking = Promise.resolve();
    // As server/index.ts: a new team session asks the Admin soon.
    second.sessions.onSessionIssued((session) => { if (session.membershipAuthority === "team") asking = second.soon(); });
    second.setDown(true);
    const paired = second.pair(taken);
    expect(paired, "a pairing in the next run before the roster answer").toBeTruthy();
    await asking;
    expect([second.may("scout", keyOf(ADA.email)), second.may("atlas", keyOf(ALI.email))], "no answer from the Admin in this run").toEqual([false, false]);
    second.setDown(false);
    clock += TEAM_ROSTER_SOON_MS;
    second.signIn(ALI);
    await asking;
    expect(second.sessions.authenticate(paired!), "the Admin answered that Ada left").toBeNull();
    expect([second.may("scout", keyOf(ADA.email)), second.keys.authorize("scout", scout)]).toEqual([false, false]);
    expect([second.may("atlas", keyOf(ALI.email)), second.keys.authorize("atlas", atlas)]).toEqual([true, true]);
  });

  it("takes a maker's role and the age of the Admin's word from its roster answer only, never from a pairing or the saved directory", async () => {
    const roster: Record<string, string | null> = { [ALI.email]: "member", [OLIVE.email]: "owner" };
    const { people, keys, check, may, adminSigns, pair, setDown } = team(roster);
    expect(pair(adminSigns(ALI)), "the Admin pairs Ali as an Admin").toBeTruthy();
    expect(pair(adminSigns(OLIVE))).toBeTruthy();
    keys.enable("ledger", keyOf(ALI.email));
    keys.enable("atlas", keyOf(OLIVE.email));
    await check();
    expect([may("ledger", keyOf(ALI.email)), may("atlas", keyOf(OLIVE.email))], "the roster answer: Ali is a member now, who may not edit the bot").toEqual([false, true]);
    expect(pair(adminSigns(ALI)), "a pairing at the old role, before the next roster answer").toBeTruthy();
    expect(people.everyone().find((one) => one.email === ALI.email)?.role, "the saved directory takes the pairing's role").toBe("admin");
    expect(may("ledger", keyOf(ALI.email)), "the key keeps the role of the roster answer").toBe(false);
    setDown(true);
    clock += KEY_MAKER_WORD_MS + 1;
    await check();
    expect(pair(adminSigns(OLIVE)), "a pairing a day after the last roster answer").toBeTruthy();
    expect(may("atlas", keyOf(OLIVE.email)), "is no newer word").toBe(false);
    setDown(false);
    await check();
    expect(may("atlas", keyOf(OLIVE.email))).toBe(true);
  });

  it("waits for the Admin after a clean stop that could not write a role change", async () => {
    const roster: Record<string, string | null> = { [ALI.email]: "admin" };
    const before = team(roster);
    before.people.seen(ALI.email, "admin");
    before.keys.enable("ledger", keyOf(ALI.email));
    roster[ALI.email] = "member";
    block("people");
    clock += TEAM_ROSTER_EVERY_MS;
    await before.check();
    expect(before.may("ledger", keyOf(ALI.email)), "a member who may not edit the bot").toBe(false);
    before.word.close();
    before.sessions.close();
    unblock("people");
    const after = team(roster);
    expect(after.people.everyone().find((one) => one.email === ALI.email)?.role, "the saved directory still says admin").toBe("admin");
    expect(after.may("ledger", keyOf(ALI.email)), "so the next start waits for the Admin").toBe(false);
    clock += TEAM_ROSTER_EVERY_MS;
    await after.check();
    expect(after.may("ledger", keyOf(ALI.email))).toBe(false);
    expect(createTeamPeople(join(dir, "people")).everyone().find((one) => one.email === ALI.email)?.role, "written now").toBe("member");
  });

  it("keeps a key while the Admin answers, stops it after a day without an answer, and starts it at the next answer", async () => {
    const { people, keys, check, may, setDown } = team({ [OLIVE.email]: "owner" });
    people.seen(OLIVE.email, "owner");
    keys.enable("ledger", keyOf(OLIVE.email));
    for (let hour = 1; hour <= 30; hour += 1) { clock += 60 * 60_000; await check(); }
    expect(may("ledger", keyOf(OLIVE.email))).toBe(true);
    setDown(true);
    clock += KEY_MAKER_WORD_MS + 1;
    await check();
    expect(may("ledger", keyOf(OLIVE.email))).toBe(false);
    setDown(false);
    await check();
    expect(may("ledger", keyOf(OLIVE.email))).toBe(true);
  });
});
