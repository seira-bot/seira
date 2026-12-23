import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CODE_WRONG, type EmailSignIn } from "../account-signin.ts";
import { createPasskeyEnrollment } from "../passkey-enrollment.ts";
import { createPeopleLimit, type PeopleLimit } from "../people-limit.ts";
import * as atomic from "../atomic.ts";
import { SessionRegistry } from "../sessions.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { refusalBody, userError } from "../user-errors.ts";
import { createSignInAttempts, emailSignInRoute, type EmailSignInRouteDeps } from "./email-sign-in.ts";

const servers: Server[] = [];
const dirs: string[] = [];
const openPeople: PeopleLimit = { refuses: () => false, admit: () => null, wasRemoved: () => false } as unknown as PeopleLimit;
afterEach(async () => {
  for (const dir of dirs.splice(0)) await removeTempDir(dir);
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function fixture(verify: EmailSignIn["verify"], people: Pick<PeopleLimit, "refuses" | "admit" | "wasRemoved"> = openPeople, path = "/api/auth/email/verify", attempts: EmailSignInRouteDeps["attempts"] = { give: () => "t", matches: () => true, end: () => {}, serial: (_email, work) => work(), forget: () => {} }, issueSession?: EmailSignInRouteDeps["sessions"]["issue"], passkeys?: EmailSignInRouteDeps["passkeys"], enrollment?: EmailSignInRouteDeps["enrollment"], revoke: EmailSignInRouteDeps["sessions"]["revokePasskeys"] = () => 1) {
  const noteFailure = vi.fn();
  const revokePasskeys = vi.fn(revoke);
  const issue = vi.fn<EmailSignInRouteDeps["sessions"]["issue"]>(issueSession ?? (() => { throw new Error("no session expected"); }));
  const start = vi.fn(async () => ({ ok: true }) as const);
  const deps = {
    cloudHome: false,
    emailSignIn: { enabled: () => true, start, verify } as EmailSignIn,
    sessions: {
      attemptAllowed: () => ({ ok: true }) as const,
      noteFailure,
      clearFailures: () => {},
      issue,
      revokePasskeys,
    },
    people,
    ...(passkeys ? { passkeys } : {}),
    ...(enrollment ? { enrollment } : {}),
    cookieName: "seira_session",
    attempts,
    environment: () => ({}),
    target: () => null,
  };
  const server = createServer((req, res) => {
    void emailSignInRoute(deps, req, res, path, "POST");
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no test port");
  const post = (email = "her@example.test", cookie?: string) => fetch(`http://127.0.0.1:${address.port}/`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
    body: JSON.stringify({ email, code: "00000000" }),
  });
  return { noteFailure, post, issue, start, revokePasskeys };
}

describe("email sign-in verify", () => {
  it.each([
    [401, true],
    [403, true],
    [429, true],
    [400, false],
    [502, false],
  ])("counts a failure for the source when verify answers %i: %s", async (status, counted) => {
    const { noteFailure, post } = await fixture(async () => ({ ok: false, status, ...userError("serverError.email.codeWrong") }));
    expect((await post()).status).toBe(status);
    expect(noteFailure).toHaveBeenCalledTimes(counted ? 1 : 0);
  });
});

describe("email sign-in and the free people limit", () => {
  const roster = (count: number) => Array.from({ length: count }, (_, index) => `p${index + 1}@corp.test`);
  /** Five people signed in; `listed` names more addresses that hold no place yet, as an environment list does. */
  function fullTeam(listed: string[] = ["@corp.test"]) {
    const dataDir = mkdtempSync(join(tmpdir(), "seira-email-limit-"));
    dirs.push(dataDir);
    const lists = { admins: [...roster(5), ...listed], members: [] };
    const people = createPeopleLimit({ dataDir, env: {}, lists: () => lists, sessions: () => [], revoke() {}, applies: true, enterpriseUnlimited: () => false });
    for (const email of roster(5)) people.admit(email);
    return people;
  }
  const refusal = { errorKey: "serverError.email.workspaceFull", code: "workspace_full" };

  it("AC-05 refuses a sixth person through an @domain entry at the start, without counting a failure", async () => {
    const people = fullTeam();
    const { post, start, noteFailure } = await fixture(async () => ({ ok: true, email: "sixth@corp.test", userId: "u", scopes: ["admin"] }), people, "/api/auth/email/start");
    const reply = await post("sixth@corp.test");
    expect(reply.status).toBe(403);
    expect(await reply.json()).toMatchObject(refusal);
    expect(start).not.toHaveBeenCalled();
    expect(noteFailure).not.toHaveBeenCalled();
  });

  it("AC-05 refuses a sixth person through an @domain entry at the verify step and issues no session", async () => {
    const people = fullTeam();
    const { post, issue } = await fixture(async () => ({ ok: true, email: "sixth@corp.test", userId: "u", scopes: ["admin"] }), people);
    const reply = await post("sixth@corp.test");
    expect(reply.status).toBe(403);
    expect(await reply.json()).toMatchObject(refusal);
    expect(issue).not.toHaveBeenCalled();
  });

  it("AC-05 refuses a sixth listed address that holds no place, at the start", async () => {
    const people = fullTeam(["p6@corp.test"]);
    const { post, start } = await fixture(async () => ({ ok: true, email: "p6@corp.test", userId: "u", scopes: ["admin"] }), people, "/api/auth/email/start");
    const reply = await post("p6@corp.test");
    expect(reply.status).toBe(403);
    expect(await reply.json()).toMatchObject(refusal);
    expect(start).not.toHaveBeenCalled();
  });
});

describe("email sign-in and a person that an admin removed", () => {
  /** Two people joined through `@corp.test`; an admin removed `gone@corp.test` in Settings → People. */
  function afterRemoval() {
    const dataDir = mkdtempSync(join(tmpdir(), "seira-email-removed-"));
    dirs.push(dataDir);
    const lists = { admins: ["@corp.test"], members: [] };
    const people = createPeopleLimit({ dataDir, env: {}, lists: () => lists, sessions: () => [], revoke() {}, applies: true, enterpriseUnlimited: () => false });
    people.admit("gone@corp.test");
    people.admit("stays@corp.test");
    expect(people.removeJoined("gone@corp.test")).toBe("removed");
    return people;
  }
  const verifiedAs = (email: string) => async () => ({ ok: true, email, userId: "u", scopes: ["admin"] }) as Awaited<ReturnType<EmailSignIn["verify"]>>;
  const refusal = { errorKey: "serverError.email.notAllowed" };

  it("refuses a code request from the removed address and sends no code", async () => {
    const { post, start, noteFailure } = await fixture(verifiedAs("gone@corp.test"), afterRemoval(), "/api/auth/email/start");
    const reply = await post("Gone@Corp.test");
    expect(reply.status).toBe(403);
    expect(await reply.json()).toMatchObject(refusal);
    expect(start).not.toHaveBeenCalled();
    expect(noteFailure).toHaveBeenCalledTimes(1);
  });

  it("refuses a code that the removed address verifies and issues no session", async () => {
    const { post, issue } = await fixture(verifiedAs("gone@corp.test"), afterRemoval());
    const reply = await post("gone@corp.test");
    expect(reply.status).toBe(403);
    expect(await reply.json()).toMatchObject(refusal);
    expect(issue).not.toHaveBeenCalled();
  });

  it("still sends a code to another person at the same @domain entry", async () => {
    const { post, start } = await fixture(verifiedAs("stays@corp.test"), afterRemoval(), "/api/auth/email/start");
    expect((await post("stays@corp.test")).status).toBe(200);
    expect(start).toHaveBeenCalledTimes(1);
  });
});

describe("email sign-in attempt binding", () => {
  const ok = async () => ({ ok: true, email: "her@example.test", scopes: ["admin"], userId: "u1" }) as unknown as Awaited<ReturnType<EmailSignIn["verify"]>>;
  const session = (() => ({ token: "tok", session: { id: "s1", expiresAt: null, cookieOnly: true } })) as unknown as EmailSignInRouteDeps["sessions"]["issue"];

  it("gives an attempt cookie when start succeeds, with no Secure on plain http", async () => {
    const give = vi.fn(() => "abc");
    const { post } = await fixture(ok, openPeople, "/api/auth/email/start", { give, matches: () => true, end: () => {}, serial: (_email, work) => work(), forget: () => {} });
    const res = await post();
    expect(res.status).toBe(200);
    expect(give).toHaveBeenCalledWith("her@example.test");
    expect(res.headers.get("set-cookie")).toBe("seira_signin_attempt=abc; Path=/api/auth/email; HttpOnly; SameSite=Strict; Max-Age=600");
  });

  it("refuses verify without a matching attempt, as a wrong code, and never reaches the code check", async () => {
    const attempts = createSignInAttempts();
    const token = attempts.give("other@example.test");
    const verify = vi.fn(ok);
    const { post, issue, noteFailure } = await fixture(verify, openPeople, "/api/auth/email/verify", attempts);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    try {
      for (const cookie of [undefined, `seira_signin_attempt=${token}`]) {
        const res = await post("her@example.test", cookie);
        expect(res.status).toBe(401);
        expect(await res.json()).toEqual(refusalBody(CODE_WRONG));
      }
      const { errorCode } = refusalBody(CODE_WRONG);
      expect(errorCode).toMatch(/^SEI-AUTH-/);
      expect(warn.mock.calls.map(([line]) => String(line).startsWith(`[${errorCode}] email sign-in refused from `))).toEqual([true, true]);
    } finally { warn.mockRestore(); }
    expect(verify).not.toHaveBeenCalled();
    expect(issue).not.toHaveBeenCalled();
    expect(noteFailure).toHaveBeenCalledTimes(2);
  });

  it("clears the attempt cookie and forgets the attempt when a session is issued", async () => {
    const attempts = createSignInAttempts();
    const token = attempts.give("her@example.test");
    const { post, issue } = await fixture(ok, openPeople, "/api/auth/email/verify", attempts, session);
    const res = await post("her@example.test", `seira_signin_attempt=${token}`);
    expect(res.status).toBe(200);
    expect(issue).toHaveBeenCalledTimes(1);
    expect(res.headers.getSetCookie().some((c) => c.startsWith("seira_signin_attempt=;") && c.includes("Max-Age=0"))).toBe(true);
    expect(attempts.matches(token, "her@example.test")).toBe(false);
  });
});

describe("sign-in attempt store challenges", () => {
  it("stops matching the first token when a second one is given for the same address", () => {
    const attempts = createSignInAttempts({ now: () => 0 });
    const first = attempts.give("a@example.test");
    const second = attempts.give("A@Example.test");
    expect(attempts.matches(first, "a@example.test")).toBe(false);
    expect(attempts.matches(second, "a@example.test")).toBe(true);
  });

  it("keeps tokens of two different addresses valid together", () => {
    const attempts = createSignInAttempts({ now: () => 0 });
    const a = attempts.give("a@example.test");
    const b = attempts.give("b@example.test");
    expect(attempts.matches(a, "a@example.test")).toBe(true);
    expect(attempts.matches(b, "b@example.test")).toBe(true);
  });

  it("removes a token on end", () => {
    const attempts = createSignInAttempts({ now: () => 0 });
    const token = attempts.give("a@example.test");
    attempts.end(token);
    expect(attempts.matches(token, "a@example.test")).toBe(false);
  });
});

describe("sign-in attempt store", () => {
  it("forgets an attempt after its lifetime", () => {
    let now = 0;
    const attempts = createSignInAttempts({ now: () => now, ttlMs: 1000 });
    const token = attempts.give("Her@Example.test");
    now = 999;
    expect(attempts.matches(token, "her@example.test")).toBe(true);
    now = 1000;
    expect(attempts.matches(token, "her@example.test")).toBe(false);
  });

  it("keeps at most max attempts and drops the oldest", () => {
    const attempts = createSignInAttempts({ now: () => 0, max: 2 });
    const first = attempts.give("a@example.test");
    const second = attempts.give("b@example.test");
    const third = attempts.give("c@example.test");
    expect(attempts.matches(first, "a@example.test")).toBe(false);
    expect(attempts.matches(second, "b@example.test")).toBe(true);
    expect(attempts.matches(third, "c@example.test")).toBe(true);
  });

  it("matches only the address it was given for", () => {
    const attempts = createSignInAttempts();
    const token = attempts.give("a@example.test");
    expect(attempts.matches(token, "b@example.test")).toBe(false);
    expect(attempts.matches(undefined, "a@example.test")).toBe(false);
    expect(attempts.matches(token, "nope")).toBe(false);
  });
});

describe("email sign-in binding per challenge", () => {
  const EMAIL = "her@example.test";
  const GOOD = "12345678";

  async function mailbox() {
    let now = 0;
    let tooSoon = false;
    const attempts = createSignInAttempts({ now: () => now, ttlMs: 600_000 });
    const verify = vi.fn<EmailSignIn["verify"]>(async (_email, code) => code === GOOD
      ? { ok: true, email: EMAIL, userId: "u1", scopes: ["admin"] }
      : CODE_WRONG);
    const noteFailure = vi.fn();
    const issue = vi.fn<EmailSignInRouteDeps["sessions"]["issue"]>((() => ({ token: "tok", session: { id: "s1", expiresAt: null, cookieOnly: true } })) as unknown as EmailSignInRouteDeps["sessions"]["issue"]);
    const deps: EmailSignInRouteDeps = {
      cloudHome: false,
      emailSignIn: {
        enabled: () => true,
        start: async () => tooSoon ? { ok: false, status: 429, ...userError("serverError.email.tooMany") } : { ok: true },
        verify,
      } as EmailSignIn,
      sessions: { attemptAllowed: () => ({ ok: true }) as const, noteFailure, clearFailures: () => {}, issue, revokePasskeys: () => 0 },
      people: openPeople,
      cookieName: "seira_session",
      attempts,
      environment: () => ({}),
      target: () => null,
    };
    const server = createServer((req, res) => {
      void emailSignInRoute(deps, req, res, req.url ?? "", "POST");
    });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no test port");
    const call = (path: string, body: unknown, cookie?: string) => fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    return {
      verify, noteFailure, issue,
      advance: (ms: number) => { now += ms; },
      refuseStart: (on: boolean) => { tooSoon = on; },
      async start(): Promise<string> {
        const res = await call("/api/auth/email/start", { email: EMAIL });
        expect(res.status).toBe(200);
        return (res.headers.get("set-cookie") ?? "").split(";")[0];
      },
      submit: (cookie: string | undefined, code = GOOD) => call("/api/auth/email/verify", { email: EMAIL, code }, cookie),
    };
  }

  it("refuses the first browser once a second browser asked for a code, and lets the second one in", async () => {
    const m = await mailbox();
    const first = await m.start();
    m.advance(60_000);
    const second = await m.start();
    const refused = await m.submit(first);
    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual(refusalBody(CODE_WRONG));
    expect(m.issue).not.toHaveBeenCalled();
    expect(m.verify).not.toHaveBeenCalled();
    const accepted = await m.submit(second);
    expect(accepted.status).toBe(200);
    expect(m.issue).toHaveBeenCalledTimes(1);
  });

  it("accepts the new cookie and refuses the old cookie when the same browser asks again", async () => {
    const m = await mailbox();
    const old = await m.start();
    m.advance(60_000);
    const renewed = await m.start();
    expect(renewed).not.toBe(old);
    expect((await m.submit(old)).status).toBe(401);
    expect((await m.submit(renewed)).status).toBe(200);
  });

  it("refuses an expired attempt with the same generic answer", async () => {
    const m = await mailbox();
    const cookie = await m.start();
    m.advance(600_000);
    const res = await m.submit(cookie);
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual(refusalBody(CODE_WRONG));
    expect(m.verify).not.toHaveBeenCalled();
  });

  it("keeps the earlier binding when a later start fails", async () => {
    const m = await mailbox();
    const cookie = await m.start();
    m.refuseStart(true);
    const again = await fetch(`http://127.0.0.1:${(servers[0].address() as { port: number }).port}/api/auth/email/start`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: EMAIL }),
    });
    expect(again.status).toBe(429);
    expect(again.headers.get("set-cookie")).toBeNull();
    expect((await m.submit(cookie)).status).toBe(200);
  });

  it("answers a non-matching attempt exactly like a wrong code, and counts the failure", async () => {
    const m = await mailbox();
    const cookie = await m.start();
    const wrong = await m.submit(cookie, "87654321");
    const wrongBody = await wrong.json();
    expect(m.noteFailure).toHaveBeenCalledTimes(1);
    const stranger = await m.submit(undefined);
    expect(stranger.status).toBe(wrong.status);
    expect(await stranger.json()).toEqual(wrongBody);
    expect(m.noteFailure).toHaveBeenCalledTimes(2);
  });

  it("answers a malformed code with the format error whether or not the cookie matches", async () => {
    const m = await mailbox();
    const cookie = await m.start();
    const bound = await m.submit(cookie, "12");
    const unbound = await m.submit(undefined, "12");
    expect(bound.status).toBe(400);
    expect(unbound.status).toBe(400);
    expect(await unbound.json()).toEqual(await bound.json());
    expect(m.verify).not.toHaveBeenCalled();
    expect(m.noteFailure).not.toHaveBeenCalled();
  });
});

describe("email sign-in from a phone app", () => {
  const EMAIL = "her@example.test";
  const GOOD = "12345678";
  const ENVIRONMENT = { environmentId: "env", label: "Acme", capabilities: { emailSignIn: true, appEmailSignIn: true } };

  async function phone() {
    const attempts = createSignInAttempts({ now: () => 0, ttlMs: 600_000 });
    const verify = vi.fn<EmailSignIn["verify"]>(async (_email, code) => code === GOOD
      ? { ok: true, email: EMAIL, userId: "u1", scopes: ["client"] }
      : CODE_WRONG);
    const noteFailure = vi.fn();
    const give = vi.fn();
    const issue = vi.fn<EmailSignInRouteDeps["sessions"]["issue"]>((() => ({ token: "seira_sess_phone", session: { id: "s1", label: "Dana's phone", scopes: ["client"], expiresAt: 1 } })) as unknown as EmailSignInRouteDeps["sessions"]["issue"]);
    const deps: EmailSignInRouteDeps = {
      cloudHome: false,
      emailSignIn: { enabled: () => true, start: async () => ({ ok: true }), verify } as EmailSignIn,
      sessions: { attemptAllowed: () => ({ ok: true }) as const, noteFailure, clearFailures: () => {}, issue, revokePasskeys: () => 0 },
      people: openPeople,
      enrollment: { give, endOthers: () => {} } as unknown as EmailSignInRouteDeps["enrollment"],
      cookieName: "seira_session",
      attempts,
      environment: () => ENVIRONMENT,
      target: () => null,
    };
    const server = createServer((req, res) => {
      void emailSignInRoute(deps, req, res, req.url ?? "", "POST");
    });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no test port");
    const call = (path: string, body: unknown, cookie?: string) => fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    return {
      verify, noteFailure, issue, give, call,
      async start(email = EMAIL): Promise<string> {
        const res = await call("/api/auth/email/start", { email, app: true });
        expect(res.status).toBe(200);
        expect(res.headers.get("set-cookie")).toBeNull();
        const body = await res.json() as { ok: boolean; attempt: string };
        expect(body.ok).toBe(true);
        return body.attempt;
      },
      submit: (attempt: string | undefined, code = GOOD, email = EMAIL) => call("/api/auth/email/verify", { email, code, label: "Dana's phone", app: true, ...(attempt === undefined ? {} : { attempt }) }),
    };
  }

  it("gives the attempt in the body and sets no cookie", async () => {
    const p = await phone();
    expect(await p.start()).toMatch(/^[A-Za-z0-9_-]{43}$/);
  });

  it("answers a bearer, the session and the environment, sets no cookie and gives no passkey grant", async () => {
    const p = await phone();
    const attempt = await p.start();
    const res = await p.submit(attempt);
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(await res.json()).toEqual({ token: "seira_sess_phone", session: { id: "s1", label: "Dana's phone", scopes: ["client"], expiresAt: 1 }, environment: ENVIRONMENT });
    expect(p.issue).toHaveBeenCalledWith(expect.objectContaining({ label: "Dana's phone", email: EMAIL, userId: "u1", scopes: ["client"] }));
    expect(p.give).not.toHaveBeenCalled();
  });

  it("ends the attempt once a session is issued", async () => {
    const p = await phone();
    const attempt = await p.start();
    expect((await p.submit(attempt)).status).toBe(200);
    const again = await p.submit(attempt);
    expect(again.status).toBe(401);
    expect(await again.json()).toEqual(refusalBody(CODE_WRONG));
    expect(p.issue).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["no attempt", async () => undefined],
    ["an attempt the server never gave", async () => "x".repeat(43)],
  ])("answers %s exactly like a wrong code, counts the failure and never reaches the code check", async (_name, attemptOf) => {
    const p = await phone();
    await p.start();
    const res = await p.submit(await attemptOf());
    expect(res.status).toBe(401);
    expect(await res.json()).toEqual(refusalBody(CODE_WRONG));
    expect(p.noteFailure).toHaveBeenCalledTimes(1);
    expect(p.verify).not.toHaveBeenCalled();
    expect(p.issue).not.toHaveBeenCalled();
  });

  it("refuses an older attempt once the same address asked again", async () => {
    const p = await phone();
    const old = await p.start();
    const renewed = await p.start();
    expect((await p.submit(old)).status).toBe(401);
    expect((await p.submit(renewed)).status).toBe(200);
  });

  it("refuses the attempt of another address", async () => {
    const p = await phone();
    const other = await p.start("someone@example.test");
    await p.start();
    expect((await p.submit(other)).status).toBe(401);
    expect(p.verify).not.toHaveBeenCalled();
  });

  it("does not read the attempt from a body without app: true, nor from a cookie with app: true", async () => {
    const p = await phone();
    const attempt = await p.start();
    const asBrowser = await p.call("/api/auth/email/verify", { email: EMAIL, code: GOOD, attempt });
    expect(asBrowser.status).toBe(401);
    const asCookie = await p.call("/api/auth/email/verify", { email: EMAIL, code: GOOD, app: true }, `seira_signin_attempt=${attempt}`);
    expect(asCookie.status).toBe(401);
    expect(p.issue).not.toHaveBeenCalled();
  });

  it("still gives a browser the cookie and no attempt in the body", async () => {
    const p = await phone();
    const res = await p.call("/api/auth/email/start", { email: EMAIL });
    expect(res.status).toBe(200);
    expect(res.headers.get("set-cookie")).toMatch(/^seira_signin_attempt=[A-Za-z0-9_-]{43};/);
    expect(await res.json()).toEqual({ ok: true });
  });
});

describe("email sign-in and passkeys", () => {
  it("answers 503, issues no session, gives no grant and still revokes when the removal cannot be saved", async () => {
    const confirmEmail = vi.fn(() => ({ removed: ["old-1"], saved: false }));
    const give = vi.fn();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const attempts = createSignInAttempts();
    const token = attempts.give("her@example.test");
    const done = await fixture(ok, openPeople, "/api/auth/email/verify", attempts, session, { confirmEmail }, { give, endOthers: vi.fn() });
    const reply = await done.post("her@example.test", `seira_signin_attempt=${token}`);
    expect(reply.status).toBe(503);
    expect(await reply.json()).toMatchObject({ errorKey: "serverError.passkey.saveFailed" });
    expect(done.issue).not.toHaveBeenCalled();
    expect(give).not.toHaveBeenCalled();
    expect(done.revokePasskeys.mock.calls[0]![0]("old-1")).toBe(true);
    expect(reply.headers.getSetCookie()).toEqual([]);
  });

  it("answers 503 with no session and no grant, and keeps every session of the old passkey ended, when that end cannot be saved", async () => {
    const dir = mkdtempSync(join(tmpdir(), "seira-email-passkey-sessions-"));
    dirs.push(dir);
    const registry = new SessionRegistry({ file: join(dir, "sessions.json"), emailScopes: () => ["admin"] });
    const opened = (passkeyId?: string) => registry.issue({ label: "Laptop", scopes: ["admin"], email: "her@example.test", userId: "u0", ...(passkeyId ? { passkeyId } : {}) });
    const first = opened("old-1"), second = opened("old-1"), third = opened("old-2"), plain = opened();
    const confirmEmail = vi.fn(() => ({ removed: ["old-1", "old-2"], saved: true }));
    const give = vi.fn();
    vi.spyOn(console, "error").mockImplementation(() => {});
    const attempts = createSignInAttempts();
    const token = attempts.give("her@example.test");
    const done = await fixture(ok, openPeople, "/api/auth/email/verify", attempts, (input) => registry.issue(input), { confirmEmail }, { give, endOthers: vi.fn() }, (gone) => registry.revokePasskeys(gone));
    const writes = vi.spyOn(atomic, "writeFileAtomic").mockImplementation(() => { throw new Error("EIO"); });
    const reply = await done.post("her@example.test", `seira_signin_attempt=${token}`);
    writes.mockRestore();
    expect(reply.status).toBe(503);
    expect(await reply.json()).toMatchObject({ errorKey: "serverError.passkey.saveFailed" });
    expect(done.issue).not.toHaveBeenCalled();
    expect(give).not.toHaveBeenCalled();
    expect(reply.headers.getSetCookie()).toEqual([]);
    for (const ended of [first, second, third]) expect(registry.authenticate(ended.token)).toBeNull();
    expect(registry.authenticate(plain.token)).not.toBeNull();
    expect(registry.list()).toHaveLength(1);
    registry.close();
  });

  it("ends the grants of the old account once another account for the address is verified, also when the save fails", async () => {
    const grants = createPasskeyEnrollment();
    grants.give("old", { email: "her@example.test", userId: "u0" });
    grants.give("same", { email: "her@example.test", userId: "u1" });
    grants.give("other", { email: "him@example.test", userId: "u9" });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const attempts = createSignInAttempts();
    const token = attempts.give("her@example.test");
    const done = await fixture(ok, openPeople, "/api/auth/email/verify", attempts, session, { confirmEmail: () => ({ removed: ["old-1"], saved: false }) }, grants);
    expect((await done.post("her@example.test", `seira_signin_attempt=${token}`)).status).toBe(503);
    expect(done.issue).not.toHaveBeenCalled();
    expect(grants.has("old", { email: "her@example.test", userId: "u0" })).toBe(false);
    expect(grants.has("same", { email: "her@example.test", userId: "u1" })).toBe(true);
    expect(grants.has("other", { email: "him@example.test", userId: "u9" })).toBe(true);
  });

  it("revokes the sessions of the passkeys that the store removed and gives a grant for the new session", async () => {
    const confirmEmail = vi.fn(() => ({ removed: ["old-1", "old-2"], saved: true }));
    const give = vi.fn();
    const attempts = createSignInAttempts();
    const token = attempts.give("her@example.test");
    const done = await fixture(ok, openPeople, "/api/auth/email/verify", attempts, session, { confirmEmail }, { give, endOthers: vi.fn() });
    expect((await done.post("her@example.test", `seira_signin_attempt=${token}`)).status).toBe(200);
    expect(done.revokePasskeys).toHaveBeenCalledTimes(1);
    const gone = done.revokePasskeys.mock.calls[0]![0];
    expect([gone("old-1"), gone("old-2"), gone("kept")]).toEqual([true, true, false]);
    expect(give).toHaveBeenCalledWith("s", { email: "her@example.test", userId: "u1" });
    const refused = vi.fn();
    const wrong = await fixture(async () => ({ ok: false, status: 401, ...userError("serverError.email.codeWrong") }), openPeople, "/api/auth/email/verify", undefined, undefined, { confirmEmail: vi.fn(() => ({ removed: ["x"], saved: true })) }, { give: refused, endOthers: refused });
    await wrong.post();
    expect(refused).not.toHaveBeenCalled();
    expect(wrong.revokePasskeys).not.toHaveBeenCalled();
  });

  const ok = async () => ({ ok: true, email: "her@example.test", scopes: ["admin"], userId: "u1" }) as unknown as Awaited<ReturnType<EmailSignIn["verify"]>>;
  const session: EmailSignInRouteDeps["sessions"]["issue"] = () => ({ token: "t", session: { id: "s", createdAt: 1 } } as never);
  it("F2 tells the passkey store about the email sign-in after a session opens, and not after a refusal", async () => {
    const confirmEmail = vi.fn();
    const attempts = createSignInAttempts();
    const token = attempts.give("her@example.test");
    const done = await fixture(ok, openPeople, "/api/auth/email/verify", attempts, session, { confirmEmail });
    expect((await done.post("her@example.test", `seira_signin_attempt=${token}`)).status).toBe(200);
    expect(confirmEmail).toHaveBeenCalledTimes(1);
    expect(confirmEmail).toHaveBeenCalledWith("her@example.test", expect.any(Number), "u1");
    const refused = vi.fn();
    const wrong = await fixture(async () => ({ ok: false, status: 401, ...userError("serverError.email.codeWrong") }), openPeople, "/api/auth/email/verify", undefined, undefined, { confirmEmail: refused });
    await wrong.post();
    expect(refused).not.toHaveBeenCalled();
  });
});

describe("email sign-in start and verify run one at a time per address", () => {
  const EMAIL = "her@example.test";
  const codeOf = (n: number) => String(10000000 + n);

  interface Pending { n: number; finish(result: "ok" | number): void }

  async function mailbox() {
    let made = 0;
    let stored: string | null = null;
    const pending: Pending[] = [];
    const startCalls: number[] = [];
    const attempts = createSignInAttempts({ now: () => 0, ttlMs: 600_000 });
    const verify = vi.fn<EmailSignIn["verify"]>(async (_email, code) => code === stored
      ? { ok: true, email: EMAIL, userId: "u1", scopes: ["admin"] }
      : CODE_WRONG);
    const issue = vi.fn<EmailSignInRouteDeps["sessions"]["issue"]>((() => ({ token: "tok", session: { id: "s1", expiresAt: null, cookieOnly: true } })) as unknown as EmailSignInRouteDeps["sessions"]["issue"]);
    const deps: EmailSignInRouteDeps = {
      cloudHome: false,
      emailSignIn: {
        enabled: () => true,
        start: (async () => {
          const n = ++made;
          startCalls.push(n);
          stored = codeOf(n);
          return new Promise((resolve) => {
            pending.push({
              n,
              finish: (result) => resolve(result === "ok" ? { ok: true } : { ok: false, status: result, ...userError("serverError.email.tooMany") }),
            });
          });
        }) as unknown as EmailSignIn["start"],
        verify,
      } as EmailSignIn,
      sessions: { attemptAllowed: () => ({ ok: true }) as const, noteFailure: () => {}, clearFailures: () => {}, issue, revokePasskeys: () => 0 },
      people: openPeople,
      cookieName: "seira_session",
      attempts,
      environment: () => ({}),
      target: () => null,
    };
    const server = createServer((req, res) => {
      void emailSignInRoute(deps, req, res, req.url ?? "", "POST");
    });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no test port");
    const call = (path: string, body: unknown, cookie?: string) => fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    const settle = () => new Promise((resolve) => setTimeout(resolve, 30));
    return {
      verify, issue, startCalls, settle,
      begin: (): Promise<Response> => call("/api/auth/email/start", { email: EMAIL }),
      submit: (cookie: string | undefined, code: string) => call("/api/auth/email/verify", { email: EMAIL, code }, cookie),
      finish(n: number, result: "ok" | number = "ok") {
        const item = pending.find((entry) => entry.n === n);
        if (!item) throw new Error(`start ${n} not called`);
        item.finish(result);
      },
    };
  }

  const cookieOf = async (res: Response) => {
    expect(res.status).toBe(200);
    return (res.headers.get("set-cookie") ?? "").split(";")[0];
  };

  it("runs the second start only after the first one ends, and binds the start whose code was made last", async () => {
    const m = await mailbox();
    const first = m.begin();
    await m.settle();
    const second = m.begin();
    await m.settle();
    expect(m.startCalls).toEqual([1]);
    m.finish(1);
    const cookieA = await cookieOf(await first);
    await m.settle();
    expect(m.startCalls).toEqual([1, 2]);
    m.finish(2);
    const cookieB = await cookieOf(await second);
    const refused = await m.submit(cookieA, codeOf(2));
    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual(refusalBody(CODE_WRONG));
    expect((await m.submit(cookieB, codeOf(2))).status).toBe(200);
  });

  it("makes a verify wait for a start in flight, then refuses it as a wrong code", async () => {
    const m = await mailbox();
    const first = m.begin();
    await m.settle();
    m.finish(1);
    const cookieA = await cookieOf(await first);
    const second = m.begin();
    await m.settle();
    const verifying = m.submit(cookieA, codeOf(1));
    await m.settle();
    expect(m.verify).not.toHaveBeenCalled();
    m.finish(2);
    expect((await second).status).toBe(200);
    const refused = await verifying;
    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual(refusalBody(CODE_WRONG));
    expect(m.verify).not.toHaveBeenCalled();
  });

  it("ends the binding when a later start fails with a server error", async () => {
    const m = await mailbox();
    const first = m.begin();
    await m.settle();
    m.finish(1);
    const cookieA = await cookieOf(await first);
    const second = m.begin();
    await m.settle();
    m.finish(2, 502);
    expect((await second).status).toBe(502);
    for (const code of [codeOf(1), codeOf(2)]) {
      const res = await m.submit(cookieA, code);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual(refusalBody(CODE_WRONG));
    }
    expect(m.issue).not.toHaveBeenCalled();
  });

  it("keeps the binding when a later start is refused before a code is made", async () => {
    const stored = codeOf(1);
    const attempts = createSignInAttempts({ now: () => 0 });
    const verify = vi.fn<EmailSignIn["verify"]>(async (_email, code) => code === stored
      ? { ok: true, email: EMAIL, userId: "u1", scopes: ["admin"] }
      : CODE_WRONG);
    let startCount = 0;
    const deps: EmailSignInRouteDeps = {
      cloudHome: false,
      emailSignIn: {
        enabled: () => true,
        start: async () => (++startCount === 1 ? { ok: true } : { ok: false, status: 429, ...userError("serverError.email.tooMany") }),
        verify,
      } as EmailSignIn,
      sessions: { attemptAllowed: () => ({ ok: true }) as const, noteFailure: () => {}, clearFailures: () => {}, revokePasskeys: () => 0, issue: (() => ({ token: "tok", session: { id: "s1", expiresAt: null, cookieOnly: true } })) as unknown as EmailSignInRouteDeps["sessions"]["issue"] },
      people: openPeople,
      cookieName: "seira_session",
      attempts,
      environment: () => ({}),
      target: () => null,
    };
    const server = createServer((req, res) => {
      void emailSignInRoute(deps, req, res, req.url ?? "", "POST");
    });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no test port");
    const call = (path: string, body: unknown, cookie?: string) => fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(cookie ? { cookie } : {}) },
      body: JSON.stringify(body),
    });
    const cookieA = await cookieOf(await call("/api/auth/email/start", { email: EMAIL }));
    expect((await call("/api/auth/email/start", { email: EMAIL })).status).toBe(429);
    expect((await call("/api/auth/email/verify", { email: EMAIL, code: codeOf(1) }, cookieA)).status).toBe(200);
  });

  it("lets exactly one of two concurrent verifies with the same cookie and code sign in", async () => {
    const m = await mailbox();
    const first = m.begin();
    await m.settle();
    m.finish(1);
    const cookieA = await cookieOf(await first);
    const results = await Promise.all([m.submit(cookieA, codeOf(1)), m.submit(cookieA, codeOf(1))]);
    expect(results.map((res) => res.status).sort()).toEqual([200, 401]);
    expect(m.issue).toHaveBeenCalledTimes(1);
  });
});

describe("sign-in attempt store serial", () => {
  const gate = () => {
    let release!: () => void;
    const promise = new Promise<void>((resolve) => { release = resolve; });
    return { promise, release };
  };
  const tick = () => new Promise((resolve) => setTimeout(resolve, 5));

  it("runs work for one address in call order, one at a time, and continues after a rejection", async () => {
    const attempts = createSignInAttempts();
    const log: string[] = [];
    const first = gate();
    const a = attempts.serial("A@Example.test", async () => { log.push("a-start"); await first.promise; log.push("a-end"); throw new Error("boom"); });
    const b = attempts.serial("a@example.test", async () => { log.push("b-start"); return "b"; });
    await tick();
    expect(log).toEqual(["a-start"]);
    first.release();
    await expect(a).rejects.toThrow("boom");
    await expect(b).resolves.toBe("b");
    expect(log).toEqual(["a-start", "a-end", "b-start"]);
  });

  it("runs work for different addresses in parallel", async () => {
    const attempts = createSignInAttempts();
    const hold = gate();
    const log: string[] = [];
    const a = attempts.serial("a@example.test", async () => { log.push("a"); await hold.promise; });
    const b = attempts.serial("b@example.test", async () => { log.push("b"); });
    await b;
    expect(log).toEqual(["a", "b"]);
    hold.release();
    await a;
  });

  it("forgets the current binding for an address on forget", () => {
    const attempts = createSignInAttempts({ now: () => 0 });
    const token = attempts.give("a@example.test");
    const other = attempts.give("b@example.test");
    attempts.forget("A@example.test");
    expect(attempts.matches(token, "a@example.test")).toBe(false);
    expect(attempts.matches(other, "b@example.test")).toBe(true);
  });
});
