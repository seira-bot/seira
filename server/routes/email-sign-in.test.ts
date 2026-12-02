import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { CODE_WRONG, type EmailSignIn } from "../account-signin.ts";
import { createPeopleLimit, type PeopleLimit } from "../people-limit.ts";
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

async function fixture(verify: EmailSignIn["verify"], people: Pick<PeopleLimit, "refuses" | "admit" | "wasRemoved"> = openPeople, path = "/api/auth/email/verify", attempts: EmailSignInRouteDeps["attempts"] = { give: () => "t", matches: () => true, end: () => {} }, issueSession?: EmailSignInRouteDeps["sessions"]["issue"], passkeys?: EmailSignInRouteDeps["passkeys"]) {
  const noteFailure = vi.fn();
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
    },
    people,
    ...(passkeys ? { passkeys } : {}),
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
  return { noteFailure, post, issue, start };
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
    const { post } = await fixture(ok, openPeople, "/api/auth/email/start", { give, matches: () => true, end: () => {} });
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
    for (const cookie of [undefined, `seira_signin_attempt=${token}`]) {
      const res = await post("her@example.test", cookie);
      expect(res.status).toBe(401);
      expect(await res.json()).toEqual(refusalBody(CODE_WRONG));
    }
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

describe("email sign-in and passkeys", () => {
  const ok = async () => ({ ok: true, email: "her@example.test", scopes: ["admin"], userId: "u1" }) as unknown as Awaited<ReturnType<EmailSignIn["verify"]>>;
  const session: EmailSignInRouteDeps["sessions"]["issue"] = () => ({ token: "t", session: { id: "s", createdAt: 1 } } as never);
  it("F2 tells the passkey store about the email sign-in after a session opens, and not after a refusal", async () => {
    const confirmEmail = vi.fn();
    const attempts = createSignInAttempts();
    const token = attempts.give("her@example.test");
    const done = await fixture(ok, openPeople, "/api/auth/email/verify", attempts, session, { confirmEmail });
    expect((await done.post("her@example.test", `seira_signin_attempt=${token}`)).status).toBe(200);
    expect(confirmEmail).toHaveBeenCalledTimes(1);
    expect(confirmEmail).toHaveBeenCalledWith("her@example.test", expect.any(Number));
    const refused = vi.fn();
    const wrong = await fixture(async () => ({ ok: false, status: 401, ...userError("serverError.email.codeWrong") }), openPeople, "/api/auth/email/verify", undefined, undefined, { confirmEmail: refused });
    await wrong.post();
    expect(refused).not.toHaveBeenCalled();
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
      sessions: { attemptAllowed: () => ({ ok: true }) as const, noteFailure, clearFailures: () => {}, issue },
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
