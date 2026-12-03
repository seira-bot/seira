import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SESSION_MAX_AGE_MS } from "../sessions.ts";
import { refusalBody, userError } from "../user-errors.ts";
import { createPasskeyStore, type PasskeyStore } from "../passkeys.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { assertion, b64, makeAuthenticator, type Authenticator, type Ceremony } from "../testing/webauthn-fixtures.ts";
import {
  CHALLENGE_TTL_MS, createPasskeyChallenges, MAX_CHALLENGES_PER_SOURCE, MAX_OPEN_CHALLENGES, OPTION_WINDOW_MS, passkeySignInRoute, type PasskeySignInDeps,
} from "./passkey-sign-in.ts";

const ORIGIN = "https://seira.example.com";
const EMAIL = "her@example.test";
const servers: Server[] = [];
const dirs: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) await removeTempDir(dir);
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

async function fixture(over: Partial<PasskeySignInDeps> = {}, lists: { admins: string[]; members: string[] } = { admins: [], members: [EMAIL] }) {
  const dir = mkdtempSync(join(tmpdir(), "seira-passkey-signin-"));
  dirs.push(dir);
  const store: PasskeyStore = createPasskeyStore({ dataDir: dir });
  const auth: Authenticator = makeAuthenticator("es256");
  const handle = store.handleFor(EMAIL)!;
  store.add(EMAIL, {
    id: b64(auth.credentialId), publicKey: auth.publicKey, alg: auth.alg, rpId: "seira.example.com", signCount: 0, backupEligible: false,
    backedUp: false, transports: [], name: "Laptop", userId: `email:${EMAIL}`, createdAt: 1, lastUsedAt: null, emailConfirmedAt: Date.now(),
  });
  const noteFailure = vi.fn();
  const issue = vi.fn((input: { label: string; scopes: string[]; userId?: string; email?: string; passkeyId?: string }) => ({
    token: "tok", session: { id: "s1", label: input.label, scopes: input.scopes, email: input.email, createdAt: 1, lastSeenAt: 1, expiresAt: Date.now() + 60_000 },
  }));
  let clock = 0;
  const challenges = createPasskeyChallenges({ now: () => clock });
  // No email or account service is given to the route at all: passkey sign-in needs neither.
  const deps = {
    cloudHome: false, offered: () => true, origins: () => [ORIGIN], store, challenges,
    sessions: { attemptAllowed: () => ({ ok: true }) as const, noteFailure, clearFailures: vi.fn(), issue },
    people: { admit: () => null, wasRemoved: () => false }, lists: () => lists, cookieName: "seira_session", environment: () => ({ ok: true }),
    ...over,
  } as unknown as PasskeySignInDeps;
  const server = createServer((req, res) => {
    void passkeySignInRoute(deps, req, res, req.url ?? "", req.method ?? "GET");
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no test port");
  const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${address.port}${path}`, {
    method: "POST", headers: { "content-type": "application/json", origin: ORIGIN, ...headers }, body: JSON.stringify(body),
  });
  const cookieOf = (reply: Response) => (reply.headers.getSetCookie().find((line) => line.startsWith("seira_passkey_attempt=")) ?? "").split(";")[0]!;
  const begin = async () => {
    const reply = await post("/api/auth/passkey/options", {});
    const { options } = (await reply.json()) as { options: any };
    return { reply, cookie: cookieOf(reply), challenge: options.challenge as string };
  };
  const ceremony = (challenge: string, extra: Partial<Ceremony> = {}): Ceremony => ({ rpId: "seira.example.com", origin: ORIGIN, challenge, signCount: 1, ...extra });
  const verify = (credential: unknown, cookie: string, extra: Record<string, unknown> = {}) =>
    post("/api/auth/passkey/verify", { credential, ...extra }, cookie ? { cookie } : {});
  return { post, begin, verify, ceremony, auth, handle, store, noteFailure, issue, tick: (ms: number) => { clock += ms; } };
}

describe("passkey sign-in options", () => {
  it("AC-12 answers an empty allowCredentials list and requires user verification", async () => {
    const { post } = await fixture();
    const reply = await post("/api/auth/passkey/options", {});
    expect(reply.status).toBe(200);
    const { options } = (await reply.json()) as { options: any };
    expect(options).toMatchObject({ rpId: "seira.example.com", userVerification: "required", allowCredentials: [], timeout: 300000 });
    expect(options.challenge).toMatch(/^[\w-]{43}$/);
    expect(reply.headers.getSetCookie().join(";")).toMatch(/seira_passkey_attempt=[\w-]+; Path=\/api\/auth\/passkey; HttpOnly; SameSite=Strict; Secure; Max-Age=300/);
  });

  it("AC-04 answers 404 for an origin that is not trusted, on options and on verify", async () => {
    const { post } = await fixture();
    for (const path of ["/api/auth/passkey/options", "/api/auth/passkey/verify"]) {
      const reply = await post(path, {}, { origin: "https://evil.example.com" });
      expect(reply.status).toBe(404);
      expect(await reply.json()).toMatchObject({ errorKey: "serverError.passkey.notHere" });
    }
    expect((await post("/api/auth/passkey/options", {}, { origin: "" })).status).toBe(404);
  });

  it("AC-11 answers 403 on a Cloud home and 404 when passkeys are not offered", async () => {
    expect((await (await fixture({ cloudHome: true })).post("/api/auth/passkey/options", {})).status).toBe(403);
    const hidden = await fixture({ offered: () => false });
    const reply = await hidden.post("/api/auth/passkey/options", {});
    expect(reply.status).toBe(404);
    expect(await reply.json()).toMatchObject({ errorKey: "serverError.passkey.notHere" });
  });

  it("answers 415 without JSON and 429 when the source is locked", async () => {
    const plain = await fixture();
    expect((await plain.post("/api/auth/passkey/options", {}, { "content-type": "text/plain" })).status).toBe(415);
    const locked = await fixture({ sessions: { attemptAllowed: () => ({ ok: false, retryAfterMs: 5000 }), noteFailure: vi.fn(), clearFailures: vi.fn(), issue: vi.fn() } as never });
    const reply = await locked.post("/api/auth/passkey/options", {});
    expect(reply.status).toBe(429);
    expect(await reply.json()).toMatchObject({ errorKey: "serverError.signIn.tooMany" });
  });
});

describe("passkey sign-in: open challenges", () => {
  it("F5 answers 429 with the usual shape when the source holds 20 open challenges, and a retry with its cookie works", async () => {
    const f = await fixture();
    let cookie = "";
    for (let index = 0; index < MAX_CHALLENGES_PER_SOURCE; index += 1) cookie = (await f.begin()).cookie;
    const full = await f.post("/api/auth/passkey/options", {});
    expect(full.status).toBe(429);
    expect(await full.json()).toMatchObject({ errorKey: "serverError.signIn.tooMany" });
    const retry = await f.post("/api/auth/passkey/options", {}, { cookie });
    expect(retry.status).toBe(200);
  });
});

describe("passkey sign-in: request rate", () => {
  it("F5 answers 429 on the 31st options request in the window, also when each one carries the cookie", async () => {
    const f = await fixture();
    let cookie = "";
    for (let index = 0; index < 30; index += 1) cookie = (await f.post("/api/auth/passkey/options", {}, cookie ? { cookie } : {}).then((reply) => reply.headers.getSetCookie()[0]!.split(";")[0]!));
    const over = await f.post("/api/auth/passkey/options", {}, { cookie });
    expect(over.status).toBe(429);
    expect(await over.json()).toMatchObject({ errorKey: "serverError.signIn.tooMany" });
  });
});

describe("passkey sign-in verify", () => {
  it("F2 saves the counter but opens no session and answers 403 when the owner has not used email for longer than a session lasts", async () => {
    let clock = 0;
    const f = await fixture({ now: () => clock });
    clock = f.store.find(b64(f.auth.credentialId))!.credential.emailConfirmedAt + SESSION_MAX_AGE_MS + 1;
    const { cookie, challenge } = await f.begin();
    const reply = await f.verify(assertion(f.auth, f.ceremony(challenge, { signCount: 4 }), f.handle), cookie);
    expect(reply.status).toBe(403);
    expect(await reply.json()).toMatchObject({ errorKey: "serverError.passkey.emailAgain" });
    expect(f.issue).not.toHaveBeenCalled();
    expect(f.noteFailure).not.toHaveBeenCalled();
    expect(f.store.find(b64(f.auth.credentialId))?.credential.signCount).toBe(4);
  });

  it("F2 still signs in when the last email sign-in is exactly one session length ago", async () => {
    let clock = 0;
    const f = await fixture({ now: () => clock });
    clock = f.store.find(b64(f.auth.credentialId))!.credential.emailConfirmedAt + SESSION_MAX_AGE_MS;
    const { cookie, challenge } = await f.begin();
    expect((await f.verify(assertion(f.auth, f.ceremony(challenge), f.handle), cookie)).status).toBe(200);
  });

  it("AC-05 opens a session with the owner's address, user id, scopes and passkey id, and updates the counter", async () => {
    const f = await fixture();
    const { cookie, challenge } = await f.begin();
    const reply = await f.verify(assertion(f.auth, f.ceremony(challenge, { signCount: 3 }), f.handle), cookie, { label: "My laptop" });
    expect(reply.status).toBe(200);
    expect(await reply.json()).toMatchObject({ session: { id: "s1", email: EMAIL, scopes: ["client"] }, environment: { ok: true } });
    expect(f.issue).toHaveBeenCalledWith({ label: "My laptop", scopes: ["client"], userId: `email:${EMAIL}`, email: EMAIL, passkeyId: b64(f.auth.credentialId) });
    expect(f.store.find(b64(f.auth.credentialId))?.credential).toMatchObject({ signCount: 3 });
    expect(f.store.find(b64(f.auth.credentialId))?.credential.lastUsedAt).not.toBeNull();
    const cookies = reply.headers.getSetCookie().join("\n");
    expect(cookies).toMatch(/seira_passkey_attempt=; Path=\/api\/auth\/passkey;.*Max-Age=0/);
    expect(cookies).toContain("HttpOnly");
  });

  it("AC-14 signs in with no mail server and no Seira service", async () => {
    const f = await fixture();
    const { cookie, challenge } = await f.begin();
    expect((await f.verify(assertion(f.auth, f.ceremony(challenge), f.handle), cookie)).status).toBe(200);
  });

  it("gives an admin both scopes", async () => {
    const f = await fixture({}, { admins: [EMAIL], members: [] });
    const { cookie, challenge } = await f.begin();
    await f.verify(assertion(f.auth, f.ceremony(challenge), f.handle), cookie);
    expect(f.issue.mock.calls[0]![0].scopes).toEqual(["admin", "client"]);
  });

  it("AC-06 refuses every failure with one generic 401, counts it, and opens no session", async () => {
    const f = await fixture();
    const generic = userError("serverError.passkey.failed");
    const bodies: unknown[] = [];
    const attempt = async (build: (challenge: string) => unknown, withCookie = true) => {
      const { cookie, challenge } = await f.begin();
      const reply = await f.verify(build(challenge), withCookie ? cookie : "");
      expect(reply.status).toBe(401);
      bodies.push(await reply.json());
    };
    await attempt((c) => assertion(f.auth, f.ceremony(c, { type: "webauthn.create" }), f.handle));
    await attempt((c) => assertion(f.auth, f.ceremony(c, { origin: "https://evil.example.com" }), f.handle));
    await attempt((c) => assertion(f.auth, f.ceremony(c), b64("other handle")));
    await attempt((c) => assertion(f.auth, f.ceremony(c), f.handle, { signature: Buffer.from("junk") }));
    await attempt((c) => assertion(f.auth, f.ceremony(b64("other") + c), f.handle));
    await attempt((c) => assertion(f.auth, f.ceremony(c), f.handle), false);
    await attempt((c) => assertion(makeAuthenticator("es256"), f.ceremony(c), f.handle));
    await attempt(() => "not a credential");
    expect(bodies.every((body) => JSON.stringify(body) === JSON.stringify(generic))).toBe(true);
    expect(f.noteFailure).toHaveBeenCalledTimes(8);
    expect(f.issue).not.toHaveBeenCalled();
  });

  it("refuses a passkey that was made for another address of this server", async () => {
    const f = await fixture();
    const other = makeAuthenticator("es256");
    f.store.add(EMAIL, { ...f.store.find(b64(f.auth.credentialId))!.credential, id: b64(other.credentialId), publicKey: other.publicKey, rpId: "other.example.com" });
    const { cookie, challenge } = await f.begin();
    expect((await f.verify(assertion(other, f.ceremony(challenge), f.handle), cookie)).status).toBe(401);
    expect(f.issue).not.toHaveBeenCalled();
  });

  it("uses a challenge once, even when the answer is wrong", async () => {
    const f = await fixture();
    const { cookie, challenge } = await f.begin();
    expect((await f.verify(assertion(f.auth, f.ceremony(challenge), b64("wrong")), cookie)).status).toBe(401);
    expect((await f.verify(assertion(f.auth, f.ceremony(challenge), f.handle), cookie)).status).toBe(401);
    const second = await f.begin();
    const good = assertion(f.auth, f.ceremony(second.challenge), f.handle);
    expect((await f.verify(good, second.cookie)).status).toBe(200);
    expect((await f.verify(good, second.cookie)).status).toBe(401);
  });

  it("refuses a challenge that is five minutes old", async () => {
    const f = await fixture();
    const { cookie, challenge } = await f.begin();
    f.tick(CHALLENGE_TTL_MS);
    expect((await f.verify(assertion(f.auth, f.ceremony(challenge), f.handle), cookie)).status).toBe(401);
  });

  it("AC-07 refuses a counter that did not increase, and logs that the passkey may be copied", async () => {
    const f = await fixture();
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    f.store.touch(b64(f.auth.credentialId), { signCount: 5, backedUp: false });
    const { cookie, challenge } = await f.begin();
    expect((await f.verify(assertion(f.auth, f.ceremony(challenge, { signCount: 5 }), f.handle), cookie)).status).toBe(401);
    expect(warn.mock.calls.flat().join("\n")).toContain("passkey sign counter did not increase; it may be a copy");
  });

  it("opens no session when the new counter cannot be saved", async () => {
    const f = await fixture();
    vi.spyOn(f.store, "touch").mockReturnValue(false);
    const { cookie, challenge } = await f.begin();
    const reply = await f.verify(assertion(f.auth, f.ceremony(challenge), f.handle), cookie);
    expect(reply.status).toBe(503);
    expect(await reply.json()).toEqual(refusalBody(userError("serverError.passkey.saveFailed")));
    expect(f.issue).not.toHaveBeenCalled();
  });

  it("refuses a passkey made under another user id after an email sign-in, and opens no session", async () => {
    const f = await fixture();
    expect(f.store.confirmEmail(EMAIL, Date.now(), "acct-1")).toEqual({ removed: [b64(f.auth.credentialId)], saved: true });
    const { cookie, challenge } = await f.begin();
    expect((await f.verify(assertion(f.auth, f.ceremony(challenge), f.handle), cookie)).status).toBe(401);
    expect(f.issue).not.toHaveBeenCalled();
  });

  it("still signs in with a passkey of the same user id after an email sign-in", async () => {
    const f = await fixture();
    expect(f.store.confirmEmail(EMAIL, Date.now(), `email:${EMAIL}`)).toEqual({ removed: [], saved: true });
    const { cookie, challenge } = await f.begin();
    expect((await f.verify(assertion(f.auth, f.ceremony(challenge), f.handle), cookie)).status).toBe(200);
    expect(f.issue).toHaveBeenCalledWith(expect.objectContaining({ userId: `email:${EMAIL}`, email: EMAIL }));
  });

  it("AC-08 refuses an address that the lists no longer let in, with the answer of email sign-in", async () => {
    const f = await fixture({}, { admins: [], members: ["someone@else.test"] });
    const { cookie, challenge } = await f.begin();
    const reply = await f.verify(assertion(f.auth, f.ceremony(challenge), f.handle), cookie);
    expect(reply.status).toBe(403);
    expect(await reply.json()).toEqual(refusalBody(userError("serverError.email.notAllowed")));
    expect(f.issue).not.toHaveBeenCalled();
  });

  it("AC-08 refuses a person that an admin removed, and counts a failure", async () => {
    const f = await fixture({ people: { admit: () => null, wasRemoved: () => true } as never });
    const { cookie, challenge } = await f.begin();
    const reply = await f.verify(assertion(f.auth, f.ceremony(challenge), f.handle), cookie);
    expect(reply.status).toBe(403);
    expect(await reply.json()).toEqual(refusalBody(userError("serverError.email.notAllowed")));
    expect(f.noteFailure).toHaveBeenCalledTimes(1);
    expect(f.issue).not.toHaveBeenCalled();
  });

  it("AC-08 refuses when the workspace is full, with the answer of email sign-in", async () => {
    const f = await fixture({ people: { admit: () => "full", wasRemoved: () => false } as never });
    const { cookie, challenge } = await f.begin();
    const reply = await f.verify(assertion(f.auth, f.ceremony(challenge), f.handle), cookie);
    expect(reply.status).toBe(403);
    expect(await reply.json()).toMatchObject({ errorKey: "serverError.email.workspaceFull", code: "workspace_full" });
    expect(f.issue).not.toHaveBeenCalled();
  });
});

describe("open passkey challenges", () => {
  const input = (source: string) => ({ kind: "signIn" as const, origin: ORIGIN, rpId: "seira.example.com", source });

  it("F5 refuses the 21st open challenge of a source with null, drops nobody's challenge, and serves another source", () => {
    const challenges = createPasskeyChallenges({ now: () => 0 });
    const tokens = Array.from({ length: MAX_CHALLENGES_PER_SOURCE }, () => challenges.give(input("1.2.3.4"))!.token);
    expect(challenges.give(input("1.2.3.4"))).toBeNull();
    expect(challenges.size()).toBe(MAX_CHALLENGES_PER_SOURCE);
    expect(challenges.give(input("5.6.7.8"))?.token).toBeTruthy();
    expect(challenges.take(tokens[0])).toBeDefined();
    expect(challenges.give(input("1.2.3.4"))).not.toBeNull();
  });

  it("F5 evicts the oldest challenge of any source when the pool holds 1000, and never refuses for that", () => {
    const challenges = createPasskeyChallenges({ now: () => 0 });
    const first = challenges.give(input("s0"))!.token;
    for (let index = 1; index < MAX_OPEN_CHALLENGES; index += 1) challenges.give(input(`s${index}`));
    expect(challenges.size()).toBe(MAX_OPEN_CHALLENGES);
    expect(challenges.give(input("late"))).not.toBeNull();
    expect(challenges.size()).toBe(MAX_OPEN_CHALLENGES);
    expect(challenges.take(first)).toBeUndefined();
  });

  it("F5 keeps the sign-in pool and the add pool apart", () => {
    const challenges = createPasskeyChallenges({ now: () => 0, max: 3, perSource: 2 });
    const add = challenges.give({ ...input("session:1"), kind: "add" })!.token;
    for (let index = 0; index < 10; index += 1) challenges.give(input(`s${index}`));
    expect(challenges.size("signIn")).toBe(3);
    expect(challenges.take(add)).toBeDefined();
    const kept = challenges.give(input("x"))!.token;
    for (let index = 0; index < 10; index += 1) challenges.give({ ...input(`session:${index}`), kind: "add" });
    expect(challenges.size("add")).toBe(3);
    expect(challenges.take(kept)).toBeDefined();
    expect(challenges.give({ ...input("x"), kind: "add" })).not.toBeNull();
    expect(challenges.give({ ...input("x"), kind: "add" })).not.toBeNull();
    expect(challenges.give({ ...input("x"), kind: "add" })).toBeNull();
    expect(challenges.give(input("x"))).not.toBeNull();
  });

  it("F5 refuses the 31st options request of a source in five minutes, counts replacing requests, and allows again after the window", () => {
    let clock = 0;
    const challenges = createPasskeyChallenges({ now: () => clock });
    for (let index = 0; index < 30; index += 1) expect(challenges.allowOptions("a")).toBe(true);
    expect(challenges.allowOptions("a")).toBe(false);
    expect(challenges.allowOptions("b")).toBe(true);
    clock = OPTION_WINDOW_MS - 1;
    expect(challenges.allowOptions("a")).toBe(false);
    clock = OPTION_WINDOW_MS;
    expect(challenges.allowOptions("a")).toBe(true);
  });

  it("F5 frees the places of expired challenges before it counts", () => {
    let clock = 0;
    const challenges = createPasskeyChallenges({ now: () => clock });
    for (let index = 0; index < MAX_CHALLENGES_PER_SOURCE; index += 1) challenges.give(input("a"));
    clock = CHALLENGE_TTL_MS;
    expect(challenges.give(input("a"))).not.toBeNull();
    expect(challenges.size()).toBe(1);
  });

  it("F5 lets a retry replace the challenge that its cookie names, at a full source too", () => {
    const challenges = createPasskeyChallenges({ now: () => 0 });
    let token = "";
    for (let index = 0; index < MAX_CHALLENGES_PER_SOURCE; index += 1) token = challenges.give(input("a"))!.token;
    const again = challenges.give({ ...input("a"), replaces: token });
    expect(again).not.toBeNull();
    expect(challenges.size()).toBe(MAX_CHALLENGES_PER_SOURCE);
    expect(challenges.take(token)).toBeUndefined();
    expect(challenges.take(again!.token)).toBeDefined();
  });

  it("F5 never replaces a challenge of another source or another kind", () => {
    const challenges = createPasskeyChallenges({ now: () => 0 });
    const theirs = challenges.give(input("b"))!.token;
    const mine = challenges.give({ ...input("a"), replaces: theirs });
    expect(mine).not.toBeNull();
    expect(challenges.take(theirs)).toBeDefined();
    const add = challenges.give({ ...input("a"), kind: "add" })!.token;
    challenges.give({ ...input("a"), replaces: add });
    expect(challenges.take(add)).toBeDefined();
  });

  it("AC-16 ends a challenge after five minutes and after one look", () => {
    let clock = 0;
    const challenges = createPasskeyChallenges({ now: () => clock });
    const a = challenges.give(input("s"))!.token;
    expect(challenges.take(a)).toBeDefined();
    expect(challenges.take(a)).toBeUndefined();
    const b = challenges.give(input("s"))!.token;
    clock = CHALLENGE_TTL_MS;
    expect(challenges.take(b)).toBeUndefined();
    expect(challenges.take(undefined)).toBeUndefined();
  });
});
