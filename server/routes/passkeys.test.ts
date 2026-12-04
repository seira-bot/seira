import { once } from "node:events";
import { mkdtempSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { json, readBody } from "../harness/http.ts";
import { createPasskeyStore, MAX_PASSKEYS_PER_PERSON, type Passkey } from "../passkeys.ts";
import type { RequestAuth } from "../request-auth.ts";
import { SessionRegistry } from "../sessions.ts";
import { removeTempDir } from "../testing/cleanup.ts";
import { b64, makeAuthenticator, registration } from "../testing/webauthn-fixtures.ts";
import { createPasskeyEnrollment } from "../passkey-enrollment.ts";
import { createPasskeyChallenges, MAX_CHALLENGES_PER_SOURCE } from "./passkey-sign-in.ts";
import { ADD_WINDOW_MS, createPasskeyRoutes, type PasskeyRouteDeps } from "./passkeys.ts";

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

const stored = (id: string, over: Partial<Passkey> = {}): Passkey => ({
  emailConfirmedAt: 5,
  id, publicKey: "AAAA", alg: -7, rpId: "seira.example.com", signCount: 0, backupEligible: false, backedUp: false,
  transports: [], name: "Old laptop", userId: `email:${EMAIL}`, createdAt: 5, lastUsedAt: null, ...over,
});

async function fixture(over: Partial<PasskeyRouteDeps> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "seira-passkeys-route-"));
  dirs.push(dir);
  const store = createPasskeyStore({ dataDir: dir });
  const revokePasskeys = vi.fn((_gone: (id: string) => boolean) => 1);
  const state = { passkeyId: undefined as string | undefined, clock: 1_000_000, createdAt: 1_000_000, email: EMAIL as string | undefined, via: "cookie" as "cookie" | "bearer", session: true, id: "s1", userId: `email:${EMAIL}`, live: true, removed: false, lists: { admins: [] as string[], members: [EMAIL] } };
  const enrollment = createPasskeyEnrollment({ now: () => state.clock });
  enrollment.give(state.id, { email: EMAIL, userId: state.userId });
  const deps: PasskeyRouteDeps = {
    offered: () => true, origins: () => [ORIGIN], store, challenges: createPasskeyChallenges(), enrollment, sessions: { revokePasskeys, isLive: () => state.live }, people: { wasRemoved: () => state.removed }, lists: () => state.lists,
    serverName: () => "My server", now: () => state.clock, ...over,
  };
  const handler = createPasskeyRoutes(deps);
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://x");
    const auth: RequestAuth = state.session
      ? { kind: "session", via: state.via, scopes: ["client"], session: { id: state.id, createdAt: state.createdAt, email: state.email, userId: state.userId, passkeyId: state.passkeyId } as never }
      : { kind: "loopback", scopes: ["admin", "client"] };
    const out = await handler({ req, res, url, path: url.pathname, method: req.method ?? "GET", auth, json, readBody });
    if (!res.headersSent) json(res, 599, { passed: true, out: String(out) });
  });
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no test port");
  const call = (method: string, path: string, body?: unknown, headers: Record<string, string> = {}) => fetch(`http://127.0.0.1:${address.port}${path}`, {
    method, headers: { "content-type": "application/json", origin: ORIGIN, ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const addCookie = (reply: Response) => (reply.headers.getSetCookie().find((line) => line.startsWith("seira_passkey_add=")) ?? "").split(";")[0]!;
  const begin = async () => {
    const reply = await call("POST", "/api/auth/passkeys/options", {});
    const body = (await reply.json()) as any;
    return { reply, body, cookie: addCookie(reply), challenge: body.options?.challenge as string };
  };
  const auth = makeAuthenticator("es256");
  const credential = (challenge: string, extra: Record<string, unknown> = {}) => registration(auth, { rpId: "seira.example.com", origin: ORIGIN, challenge, ...extra });
  return { call, begin, state, store, enrollment, revokePasskeys, auth, credential, dir };
}

describe("own passkeys: options", () => {
  it("AC-02 returns creation options with a stable handle per person and a challenge bound to the browser", async () => {
    const f = await fixture();
    f.store.add(EMAIL, stored("existing-id"));
    const first = await f.begin();
    expect(first.reply.status).toBe(200);
    expect(first.body.options).toMatchObject({
      rp: { id: "seira.example.com", name: "My server" },
      user: { name: EMAIL, displayName: EMAIL },
      pubKeyCredParams: [{ type: "public-key", alg: -7 }, { type: "public-key", alg: -8 }, { type: "public-key", alg: -257 }],
      timeout: 300000, attestation: "none",
      authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
      excludeCredentials: [{ type: "public-key", id: "existing-id" }],
    });
    expect(first.body.options.challenge).toMatch(/^[\w-]{43}$/);
    expect(first.reply.headers.getSetCookie().join(";")).toMatch(/seira_passkey_add=[\w-]+; Path=\/api\/auth\/passkeys; HttpOnly; SameSite=Strict; Secure; Max-Age=300/);
    const second = await f.begin();
    expect(second.body.options.user.id).toBe(first.body.options.user.id);
    expect(second.body.options.challenge).not.toBe(first.body.options.challenge);
  });

  it("AC-03 refuses a session with no address, a bearer session and a session of 15 minutes or more", async () => {
    const f = await fixture();
    f.state.email = undefined;
    for (const setup of [
      () => { f.state.email = undefined; },
      () => { f.state.email = EMAIL; f.state.via = "bearer"; },
      () => { f.state.via = "cookie"; f.state.clock = f.state.createdAt + ADD_WINDOW_MS; },
    ]) {
      setup();
      const reply = await f.call("POST", "/api/auth/passkeys/options", {});
      expect(reply.status).toBe(403);
      expect(await reply.json()).toMatchObject({ errorKey: "serverError.passkey.signInAgain" });
    }
    f.state.session = false;
    expect((await f.call("POST", "/api/auth/passkeys/options", {})).status).toBe(403);
  });

  it("AC-03 refuses a fresh session that a passkey opened, on options, add and the list", async () => {
    const f = await fixture();
    const { cookie, challenge } = await f.begin();
    f.state.passkeyId = "pk-1";
    for (const reply of [await f.call("POST", "/api/auth/passkeys/options", {}), await f.call("POST", "/api/auth/passkeys", { credential: f.credential(challenge) }, { cookie })]) {
      expect(reply.status).toBe(403);
      expect(await reply.json()).toMatchObject({ errorKey: "serverError.passkey.signInAgain" });
    }
    expect(await (await f.call("GET", "/api/auth/passkeys")).json()).toMatchObject({ canAdd: false, reason: "signInAgain" });
    expect(f.store.count(EMAIL)).toBe(0);
  });

  it("AC-03 accepts a session that is 14 minutes old", async () => {
    const f = await fixture();
    f.state.clock = f.state.createdAt + ADD_WINDOW_MS - 60_000;
    expect((await f.call("POST", "/api/auth/passkeys/options", {})).status).toBe(200);
  });

  it("refuses a fresh cookie session that no email sign-in opened, on options, add and the list", async () => {
    const f = await fixture({ enrollment: { has: () => false } });
    for (const reply of [await f.call("POST", "/api/auth/passkeys/options", {}), await f.call("POST", "/api/auth/passkeys", { credential: f.credential("x".repeat(43)) })]) {
      expect(reply.status).toBe(403);
      expect(await reply.json()).toMatchObject({ errorKey: "serverError.passkey.signInAgain" });
    }
    expect(await (await f.call("GET", "/api/auth/passkeys")).json()).toMatchObject({ canAdd: false, reason: "signInAgain" });
  });

  it("AC-23 refuses a session whose grant was given to another account", async () => {
    const f = await fixture();
    f.state.userId = "acct-2";
    expect((await f.call("POST", "/api/auth/passkeys/options", {})).status).toBe(403);
    f.state.userId = `email:${EMAIL}`;
    expect((await f.call("POST", "/api/auth/passkeys/options", {})).status).toBe(200);
    f.enrollment.give("s2", { email: EMAIL, userId: "acct-2" });
    expect((await f.call("POST", "/api/auth/passkeys/options", {})).status).toBe(403);
  });

  it("AC-23 refuses the save when the grant ends while the add is in flight", async () => {
    let calls = 0;
    const f = await fixture({ enrollment: { has: () => (calls += 1) <= 2 } });
    const { cookie, challenge } = await f.begin();
    const reply = await f.call("POST", "/api/auth/passkeys", { credential: f.credential(challenge) }, { cookie });
    expect(calls).toBe(3);
    expect(reply.status).toBe(403);
    expect(await reply.json()).toMatchObject({ errorKey: "serverError.passkey.signInAgain" });
    expect(f.store.count(EMAIL)).toBe(0);
  });

  it("AC-03 refuses the save when the 15 minutes end while the add is in flight", async () => {
    let calls = 0;
    const f = await fixture({
      enrollment: {
        has: () => {
          calls += 1;
          if (calls === 2) f.state.clock = f.state.createdAt + ADD_WINDOW_MS;
          return true;
        },
      },
    });
    const { cookie, challenge } = await f.begin();
    const reply = await f.call("POST", "/api/auth/passkeys", { credential: f.credential(challenge) }, { cookie });
    expect(reply.status).toBe(403);
    expect(await reply.json()).toMatchObject({ errorKey: "serverError.passkey.signInAgain" });
    expect(f.store.count(EMAIL)).toBe(0);
  });

  it("accepts a session with a grant and refuses it when the grant is older than 15 minutes", async () => {
    const f = await fixture();
    expect(await (await f.call("GET", "/api/auth/passkeys")).json()).toMatchObject({ canAdd: true });
    const late = await fixture();
    late.state.createdAt += 10 * 60_000;
    late.state.clock += ADD_WINDOW_MS + 60_000;
    expect(late.state.clock - late.state.createdAt).toBeLessThan(ADD_WINDOW_MS);
    expect((await late.call("POST", "/api/auth/passkeys/options", {})).status).toBe(403);
    expect(await (await late.call("GET", "/api/auth/passkeys")).json()).toMatchObject({ canAdd: false, reason: "signInAgain" });
  });

  it("AC-04 answers 404 for an origin that is not trusted", async () => {
    const f = await fixture();
    const reply = await f.call("POST", "/api/auth/passkeys/options", {}, { origin: "https://evil.example.com" });
    expect(reply.status).toBe(404);
    expect(await reply.json()).toMatchObject({ errorKey: "serverError.passkey.notHere" });
  });

  it("AC-13 refuses an 11th passkey", async () => {
    const f = await fixture();
    for (let index = 0; index < MAX_PASSKEYS_PER_PERSON; index += 1) f.store.add(EMAIL, stored(`k${index}`));
    const reply = await f.call("POST", "/api/auth/passkeys/options", {});
    expect(reply.status).toBe(409);
    expect(await reply.json()).toMatchObject({ errorKey: "serverError.passkey.limit" });
  });

  it("AC-11 answers 404 when passkeys are not offered", async () => {
    const f = await fixture({ offered: () => false });
    expect((await f.call("POST", "/api/auth/passkeys/options", {})).status).toBe(404);
    expect((await f.call("GET", "/api/auth/passkeys")).status).toBe(404);
  });
});

describe("own passkeys: open challenges", () => {
  it("F5 answers 429 when the session holds 20 open challenges, and a retry with the cookie takes no extra place", async () => {
    const challenges = createPasskeyChallenges();
    const f = await fixture({ challenges });
    let cookie = "";
    for (let index = 0; index < MAX_CHALLENGES_PER_SOURCE; index += 1) cookie = (await f.begin()).cookie;
    expect((await f.call("POST", "/api/auth/passkeys/options", {})).status).toBe(429);
    const retry = await f.call("POST", "/api/auth/passkeys/options", {}, { cookie });
    expect(retry.status).toBe(200);
    expect(challenges.size()).toBe(MAX_CHALLENGES_PER_SOURCE);
  });
});

describe("own passkeys: add", () => {
  it("adds a verified passkey and lists it", async () => {
    const f = await fixture();
    const { cookie, challenge } = await f.begin();
    const reply = await f.call("POST", "/api/auth/passkeys", { credential: f.credential(challenge), name: "  My phone  " }, { cookie });
    expect(reply.status).toBe(201);
    expect(await reply.json()).toMatchObject({ passkey: { id: b64(f.auth.credentialId), name: "My phone", host: "seira.example.com", lastUsedAt: null, synced: false } });
    expect(f.store.find(b64(f.auth.credentialId))?.credential).toMatchObject({ userId: `email:${EMAIL}`, rpId: "seira.example.com", alg: -7 });
    const list = await (await f.call("GET", "/api/auth/passkeys")).json();
    expect(list).toMatchObject({ canAdd: true, passkeys: [{ id: b64(f.auth.credentialId), name: "My phone" }] });
  });

  it("F2 records the time of the creating email session as the last email sign-in", async () => {
    const f = await fixture();
    f.state.createdAt = f.state.clock - 60_000;
    const { cookie, challenge } = await f.begin();
    await f.call("POST", "/api/auth/passkeys", { credential: f.credential(challenge) }, { cookie });
    expect(f.store.list(EMAIL)[0]?.emailConfirmedAt).toBe(f.state.createdAt);
  });

  it("F4 refuses to add when the session ended, the lists dropped the address or an admin removed it, and adds nothing", async () => {
    for (const change of [
      (state: { live: boolean; removed: boolean; lists: { admins: string[]; members: string[] } }) => { state.live = false; },
      (state: { live: boolean; removed: boolean; lists: { admins: string[]; members: string[] } }) => { state.lists = { admins: [], members: ["someone@else.test"] }; },
      (state: { live: boolean; removed: boolean; lists: { admins: string[]; members: string[] } }) => { state.removed = true; },
    ]) {
      const f = await fixture();
      const { cookie, challenge } = await f.begin();
      change(f.state);
      const reply = await f.call("POST", "/api/auth/passkeys", { credential: f.credential(challenge) }, { cookie });
      expect(reply.status).toBe(403);
      expect(await reply.json()).toMatchObject({ errorKey: "serverError.passkey.signInAgain" });
      expect(f.store.count(EMAIL)).toBe(0);
    }
  });

  it("F1 refuses with the generic answer when the store refuses the record", async () => {
    const f = await fixture();
    f.state.userId = "x".repeat(400);
    f.enrollment.give(f.state.id, { email: EMAIL, userId: f.state.userId });
    const { cookie, challenge } = await f.begin();
    const reply = await f.call("POST", "/api/auth/passkeys", { credential: f.credential(challenge) }, { cookie });
    expect(reply.status).toBe(400);
    expect(await reply.json()).toMatchObject({ errorKey: "serverError.passkey.failed" });
    expect(f.store.count(EMAIL)).toBe(0);
  });

  it("names a passkey after the browser when no name is given", async () => {
    const f = await fixture();
    const { cookie, challenge } = await f.begin();
    await f.call("POST", "/api/auth/passkeys", { credential: f.credential(challenge) }, { cookie, "user-agent": "Mozilla/5.0 (X11; Linux x86_64) Chrome/120.0 Safari/537.36" });
    expect(f.store.list(EMAIL)[0]?.name).toBe("Chrome on Linux");
  });

  it("refuses a verification that fails, with one generic answer, and uses the challenge once", async () => {
    const f = await fixture();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { cookie, challenge } = await f.begin();
    const bad = await f.call("POST", "/api/auth/passkeys", { credential: f.credential(challenge, { type: "webauthn.get" }) }, { cookie });
    expect(bad.status).toBe(400);
    expect(await bad.json()).toMatchObject({ errorKey: "serverError.passkey.failed" });
    const retry = await f.call("POST", "/api/auth/passkeys", { credential: f.credential(challenge) }, { cookie });
    expect(retry.status).toBe(400);
    expect(f.store.count(EMAIL)).toBe(0);
  });

  it("refuses without the cookie of the options, and a cookie of another session", async () => {
    const f = await fixture();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const { cookie, challenge } = await f.begin();
    expect((await f.call("POST", "/api/auth/passkeys", { credential: f.credential(challenge) })).status).toBe(400);
    const again = await f.begin();
    f.enrollment.give("another-session", { email: EMAIL, userId: f.state.userId });
    f.state.id = "another-session";
    expect((await f.call("POST", "/api/auth/passkeys", { credential: f.credential(again.challenge) }, { cookie: again.cookie })).status).toBe(400);
    expect(cookie).toContain("seira_passkey_add=");
    expect(f.store.count(EMAIL)).toBe(0);
  });

  it("AC-04 answers 404 for an origin that is not trusted", async () => {
    const f = await fixture();
    const { cookie, challenge } = await f.begin();
    const reply = await f.call("POST", "/api/auth/passkeys", { credential: f.credential(challenge) }, { cookie, origin: "https://evil.example.com" });
    expect(reply.status).toBe(404);
  });

  it("AC-03 refuses to add from a bearer session or an old session", async () => {
    const f = await fixture();
    const { cookie, challenge } = await f.begin();
    f.state.via = "bearer";
    expect((await f.call("POST", "/api/auth/passkeys", { credential: f.credential(challenge) }, { cookie })).status).toBe(403);
    f.state.via = "cookie";
    f.state.clock += ADD_WINDOW_MS;
    expect((await f.call("POST", "/api/auth/passkeys", { credential: f.credential(challenge) }, { cookie })).status).toBe(403);
  });

  it("refuses a credential id that already exists for somebody else", async () => {
    const f = await fixture();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    f.store.add("him@example.test", stored(b64(f.auth.credentialId), { userId: "email:him@example.test" }));
    const { cookie, challenge } = await f.begin();
    expect((await f.call("POST", "/api/auth/passkeys", { credential: f.credential(challenge) }, { cookie })).status).toBe(400);
  });
});

describe("own passkeys: list and remove", () => {
  it("says why a passkey cannot be added", async () => {
    const f = await fixture();
    expect(await (await f.call("GET", "/api/auth/passkeys")).json()).toEqual({ passkeys: [], canAdd: true });
    expect(await (await f.call("GET", "/api/auth/passkeys", undefined, { origin: "https://evil.example.com" })).json()).toMatchObject({ canAdd: false, reason: "notHere" });
    f.state.clock += ADD_WINDOW_MS;
    expect(await (await f.call("GET", "/api/auth/passkeys")).json()).toMatchObject({ canAdd: false, reason: "signInAgain" });
    f.state.clock = f.state.createdAt;
    for (let index = 0; index < MAX_PASSKEYS_PER_PERSON; index += 1) f.store.add(EMAIL, stored(`k${index}`));
    expect(await (await f.call("GET", "/api/auth/passkeys")).json()).toMatchObject({ canAdd: false, reason: "limit" });
  });

  it("lists only the caller's own passkeys", async () => {
    const f = await fixture();
    f.store.add(EMAIL, stored("mine"));
    f.store.add("him@example.test", stored("his"));
    const list = await ((await f.call("GET", "/api/auth/passkeys")).json() as Promise<any>);
    expect(list.passkeys.map((entry: { id: string }) => entry.id)).toEqual(["mine"]);
  });

  it("AC-10 removes one's own passkey and ends the sessions it opened", async () => {
    const f = await fixture();
    f.store.add(EMAIL, stored("mine"));
    const reply = await f.call("DELETE", "/api/auth/passkeys/mine");
    expect(reply.status).toBe(200);
    expect(await reply.json()).toEqual({ removed: true });
    const gone = f.revokePasskeys.mock.calls[0]![0];
    expect([gone("mine"), gone("other")]).toEqual([true, false]);
    expect(f.store.find("mine")).toBeUndefined();
  });

  it("AC-10 still removes the passkey when the end of its sessions cannot be saved", async () => {
    const logger = vi.spyOn(console, "error").mockImplementation(() => {});
    const f = await fixture({ sessions: { revokePasskeys: () => { throw new Error("EIO"); }, isLive: () => true } });
    f.store.add(EMAIL, stored("mine"));
    const reply = await f.call("DELETE", "/api/auth/passkeys/mine");
    expect(reply.status).toBe(200);
    expect(f.store.find("mine")).toBeUndefined();
    expect(logger).toHaveBeenCalled();
  });

  it("AC-10 ends the real sessions that the passkey opened and no other", async () => {
    const dir = mkdtempSync(join(tmpdir(), "seira-passkeys-sessions-"));
    dirs.push(dir);
    const registry = new SessionRegistry({ file: join(dir, "sessions.json"), emailScopes: () => ["client"] });
    const opened = registry.issue({ label: "A", scopes: ["client"], email: EMAIL, userId: `email:${EMAIL}`, passkeyId: "mine" });
    const other = registry.issue({ label: "B", scopes: ["client"], email: EMAIL, userId: `email:${EMAIL}` });
    const f = await fixture({ sessions: registry });
    f.store.add(EMAIL, stored("mine"));
    expect((await f.call("DELETE", "/api/auth/passkeys/mine")).status).toBe(200);
    expect(registry.authenticate(opened.token)).toBeNull();
    expect(registry.authenticate(other.token)).not.toBeNull();
    registry.close();
  });

  it("answers 404 for a passkey that is not the caller's, and leaves it in place", async () => {
    const f = await fixture();
    f.store.add("him@example.test", stored("his"));
    const reply = await f.call("DELETE", "/api/auth/passkeys/his");
    expect(reply.status).toBe(404);
    expect(await reply.json()).toMatchObject({ errorKey: "serverError.passkey.notFound" });
    expect(f.store.find("his")).toBeDefined();
    expect(f.revokePasskeys).not.toHaveBeenCalled();
  });
});
