import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { ControlPlaneClient } from "../electron/control-plane-client.mjs";
import { createEmailSignIn, seiraMailOffered } from "./account-signin.ts";
import { PhonePushAccessSource, PUSH_RELAY_FILE } from "./phone-push-access.ts";
import { createSignInAttempts, emailSignInRoute, type EmailSignInRouteDeps } from "./routes/email-sign-in.ts";
import { mailLanguage, SIGN_IN_MAIL_PATH } from "./sign-in-mail-relay.ts";
import type { MailTransport } from "./sign-in-mail.ts";

const RELAY = "https://push.example.test";
const CREDENTIAL = `seira_install_${"a".repeat(22)}.${"b".repeat(43)}`;
const LISTS = { admins: ["boss@corp.test"], members: ["ada@corp.test"] };

const reply = (status: number, body: unknown = {}, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

function setup(answer: () => Response | Promise<Response> = () => reply(202, { sent: true }), options: { env?: NodeJS.ProcessEnv; on?: () => boolean; mailTransport?: MailTransport } = {}) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const fetchImpl = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
    calls.push({ url: String(url), init: init ?? {} });
    return answer();
  }) as unknown as typeof fetch;
  const access = { current: () => ({ relay: RELAY, credential: CREDENTIAL }), ensure: async () => {}, refused: vi.fn(() => false) };
  const signIn = createEmailSignIn({
    allow: LISTS, env: options.env ?? {}, fetchImpl,
    mailThroughSeira: options.on ?? (() => true), pushAccess: () => access,
    ...(options.mailTransport ? { mailTransport: options.mailTransport } : {}),
  });
  return { signIn, calls, access };
}

const sent = (calls: Array<{ init: RequestInit }>) => JSON.parse(String(calls[0]!.init.body)) as { v: number; to: string; code: string; lang: string };

afterEach(() => vi.restoreAllMocks());

describe("sign-in codes through the Seira relay", () => {
  it("AC-10 sends exactly the version, address, code and language, with the credential, and checks the code it made", async () => {
    const { signIn, calls } = setup();
    expect(signIn.enabled()).toBe(true);
    expect(await signIn.start("Ada@Corp.test", "seira.corp.test", "1.2.3.4", "pt-br")).toEqual({ ok: true });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.url).toBe(`${RELAY}${SIGN_IN_MAIL_PATH}`);
    expect(new Headers(calls[0]!.init.headers).get("authorization")).toBe(`Bearer ${CREDENTIAL}`);
    const body = sent(calls);
    expect(Object.keys(body)).toEqual(["v", "to", "code", "lang"]);
    expect(body).toMatchObject({ v: 1, to: "ada@corp.test", lang: "pt-br" });
    expect(body.code).toMatch(/^\d{8}$/);
    expect(await signIn.verify("ada@corp.test", "00000000" === body.code ? "11111111" : "00000000")).toMatchObject({ ok: false, status: 401 });
    expect(await signIn.verify("ada@corp.test", body.code)).toEqual({ ok: true, email: "ada@corp.test", userId: "email:ada@corp.test", scopes: ["client"] });
    expect(await signIn.verify("ada@corp.test", body.code)).toMatchObject({ ok: false, status: 401 });
  });

  it("AC-10 sends nothing to an address that is not on the list", async () => {
    const { signIn, calls } = setup();
    expect(await signIn.start("stranger@corp.test")).toMatchObject({ ok: false, status: 403 });
    expect(calls).toHaveLength(0);
  });

  it("AC-10 follows the switch on every call, with no restart", async () => {
    let on = false;
    const { signIn, calls } = setup(undefined, { on: () => on });
    expect(signIn.enabled()).toBe(false);
    on = true;
    expect(signIn.enabled()).toBe(true);
    await signIn.start("ada@corp.test");
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(sent(calls).lang).toBe("en");
  });

  it("AC-11 uses the own mail server and never the relay while one is set", async () => {
    const sendMail = vi.fn(async () => undefined);
    const { signIn, calls } = setup(undefined, { env: { SEIRA_SIGNIN_SMTP_URL: "smtps://u:p@mail.example.test:465", SEIRA_SIGNIN_SMTP_FROM: "codes@corp.test" }, mailTransport: { sendMail } });
    expect(await signIn.start("ada@corp.test")).toEqual({ ok: true });
    expect(sendMail).toHaveBeenCalledTimes(1);
    expect(calls).toHaveLength(0);
  });

  it.each([
    [429, { error: "rate_limited" }, "429 rate_limited"],
    [503, { error: "mail_unavailable" }, "503 mail_unavailable"],
    [502, { error: "mail_failed" }, "502 mail_failed"],
    [403, { error: "mail_stopped" }, "403 mail_stopped"],
  ])("AC-13 answers a sent code for relay answer %i, logs only the status and code, and keeps no code", async (status, body, logged) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { signIn, calls } = setup(() => reply(status, body, status === 429 ? { "retry-after": "60" } : {}));
    expect(await signIn.start("ada@corp.test")).toEqual({ ok: true });
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    const lines = warn.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(lines).toContain(logged);
    expect(lines).not.toContain("ada@corp.test");
    expect(lines).not.toContain(sent(calls).code);
    expect(lines).not.toContain(CREDENTIAL);
    expect(await signIn.verify("ada@corp.test", sent(calls).code)).toMatchObject({ ok: false, status: 401 });
  });

  it("AC-13 still answers a local resend limit with too many", async () => {
    const { signIn } = setup();
    expect(await signIn.start("ada@corp.test")).toEqual({ ok: true });
    expect(await signIn.start("ada@corp.test")).toMatchObject({ ok: false, status: 429 });
  });

  it("AC-16 answers the start while the relay never answers", async () => {
    const { signIn, calls } = setup(() => new Promise<Response>(() => undefined));
    expect(await signIn.start("ada@corp.test")).toEqual({ ok: true });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(await signIn.verify("ada@corp.test", sent(calls).code)).toMatchObject({ ok: true });
  });
});

type Outcome = "accepted" | "403" | "429" | "500" | "network" | "401, renewal fails" | "no credential";
const OUTCOMES: Outcome[] = ["accepted", "403", "429", "500", "network", "401, renewal fails", "no credential"];

function outcomeSetup(outcome: Outcome) {
  const calls: Array<{ body: { code: string } }> = [];
  const fetchImpl = (async (_url: string, init?: RequestInit) => {
    calls.push({ body: JSON.parse(String(init?.body)) as { code: string } });
    if (outcome === "network") throw new Error("offline");
    return reply(outcome === "accepted" ? 202 : outcome === "401, renewal fails" ? 401 : Number.parseInt(outcome, 10), outcome === "accepted" ? { sent: true } : { error: "x" });
  }) as unknown as typeof fetch;
  const access = {
    current: () => outcome === "no credential" ? null : { relay: RELAY, credential: CREDENTIAL },
    ensure: async () => {}, refused: vi.fn(() => false),
  };
  const signIn = createEmailSignIn({ allow: LISTS, env: {}, fetchImpl, mailThroughSeira: () => true, pushAccess: () => access });
  const settled = async () => {
    if (outcome === "accepted") await vi.waitFor(() => expect(calls).toHaveLength(1));
    else await vi.waitFor(() => expect(console.warn).toHaveBeenCalled());
  };
  return { signIn, calls, settled };
}

describe("the answer to a sign-in start never shows the relay result", () => {
  const servers: Server[] = [];
  afterEach(async () => {
    for (const server of servers.splice(0)) {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function route(signIn: ReturnType<typeof createEmailSignIn>) {
    const deps: EmailSignInRouteDeps = {
      cloudHome: false, emailSignIn: signIn,
      sessions: { attemptAllowed: () => ({ ok: true }) as const, noteFailure: () => {}, clearFailures: () => {}, revokePasskeys: () => 0, issue: (() => { throw new Error("no session expected"); }) as unknown as EmailSignInRouteDeps["sessions"]["issue"] },
      people: { refuses: () => false, admit: () => null, wasRemoved: () => false } as never,
      cookieName: "seira_session", attempts: createSignInAttempts(), environment: () => ({}), target: () => null,
    };
    const server = createServer((req, res) => { void emailSignInRoute(deps, req, res, "/api/auth/email/start", "POST"); });
    servers.push(server);
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("no test port");
    return fetch(`http://127.0.0.1:${address.port}/`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "ada@corp.test" }) });
  }

  it.each(OUTCOMES)("AC-16 starts with { ok: true } and keeps a code only when the relay took it: %s", async (outcome) => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { signIn, calls, settled } = outcomeSetup(outcome);
    expect(await signIn.start("ada@corp.test")).toEqual({ ok: true });
    await settled();
    if (outcome === "no credential") return;
    expect(await signIn.verify("ada@corp.test", calls[0]!.body.code)).toMatchObject(outcome === "accepted" ? { ok: true, userId: "email:ada@corp.test" } : { ok: false, status: 401 });
  });

  it("AC-16 gives the same status, body and cookie attributes for every relay result", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const seen: Array<{ status: number; body: string; headers: string[]; cookie: string }> = [];
    for (const outcome of OUTCOMES) {
      const { signIn, settled } = outcomeSetup(outcome);
      const answer = await route(signIn);
      await settled();
      const cookie = (answer.headers.get("set-cookie") ?? "").replace(/=[^;]*/, "=TOKEN");
      const headers = [...answer.headers.keys()].filter((name) => name !== "date").sort();
      seen.push({ status: answer.status, body: await answer.text(), headers, cookie });
    }
    expect(seen[0]).toMatchObject({ status: 200, body: JSON.stringify({ ok: true }) });
    expect(seen[0]!.cookie).toContain("HttpOnly");
    for (const one of seen) expect(one).toEqual(seen[0]);
  });

  it("AC-16 answers a second start right after the first the same way for every relay result", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const second: unknown[] = [];
    for (const outcome of OUTCOMES) {
      const { signIn, settled } = outcomeSetup(outcome);
      await signIn.start("ada@corp.test");
      await settled();
      second.push(await signIn.start("ada@corp.test"));
    }
    expect(second[0]).toMatchObject({ ok: false, status: 429 });
    for (const one of second) expect(one).toEqual(second[0]);
  });

  it.each(OUTCOMES)("AC-16 logs no address, code or credential: %s", async (outcome) => {
    const spies = (["warn", "log", "error", "info", "debug"] as const).map((name) => vi.spyOn(console, name).mockImplementation(() => undefined));
    const { signIn, calls, settled } = outcomeSetup(outcome);
    await signIn.start("ada@corp.test");
    await settled();
    const lines = spies.flatMap((spy) => spy.mock.calls.map((call) => call.join(" "))).join("\n");
    expect(lines).not.toContain("ada@corp.test");
    expect(lines).not.toContain(CREDENTIAL);
    if (calls[0]) expect(lines).not.toContain(calls[0].body.code);
  });
});

describe("the user id does not depend on the delivery method", () => {
  it("AC-17 gives email:<address> for the own mail server and for the relay", async () => {
    const mailed = vi.fn<MailTransport["sendMail"]>(async () => undefined);
    const own = setup(undefined, { env: { SEIRA_SIGNIN_SMTP_URL: "smtps://u:p@mail.example.test:465", SEIRA_SIGNIN_SMTP_FROM: "codes@corp.test" }, mailTransport: { sendMail: mailed } }).signIn;
    await own.start("ada@corp.test");
    const ownCode = /\b\d{8}\b/.exec(String(mailed.mock.calls[0]![0].text))![0];
    const relayed = setup();
    await relayed.signIn.start("ada@corp.test");
    await vi.waitFor(() => expect(relayed.calls).toHaveLength(1));
    const ownResult = await own.verify("ada@corp.test", ownCode);
    const relayResult = await relayed.signIn.verify("ada@corp.test", sent(relayed.calls).code);
    expect(ownResult).toMatchObject({ ok: true, userId: "email:ada@corp.test" });
    expect(relayResult).toEqual(ownResult);
  });
});

describe("sign-in codes through the Seira relay, retries", () => {
  it("retries with the new credential when the saved one was refused and a new one is ready", async () => {
    const NEW = `seira_install_${"c".repeat(22)}.${"d".repeat(43)}`;
    const answers = [reply(401, { error: "unauthorized" }), reply(202, { sent: true })];
    let current = CREDENTIAL;
    const calls: Array<{ authorization: string | null }> = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      calls.push({ authorization: new Headers(init?.headers).get("authorization") });
      return answers.shift()!;
    }) as unknown as typeof fetch;
    let refusedOnce = false;
    const access = { current: () => ({ relay: RELAY, credential: current }), ensure: async () => { if (refusedOnce) current = NEW; }, refused: vi.fn(() => { refusedOnce = true; return true; }) };
    const signIn = createEmailSignIn({ allow: LISTS, env: {}, fetchImpl, mailThroughSeira: () => true, pushAccess: () => access });
    expect(await signIn.start("ada@corp.test")).toEqual({ ok: true });
    await vi.waitFor(() => expect(calls).toHaveLength(2));
    expect(calls.map((call) => call.authorization)).toEqual([`Bearer ${CREDENTIAL}`, `Bearer ${NEW}`]);
  });

  it("drops the new credential too when the relay also refuses it, and sends no third time", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const NEW = `seira_install_${"c".repeat(22)}.${"d".repeat(43)}`;
    const calls: Array<{ authorization: string | null; code: string }> = [];
    const fetchImpl = (async (_url: string, init?: RequestInit) => {
      calls.push({ authorization: new Headers(init?.headers).get("authorization"), code: (JSON.parse(String(init?.body)) as { code: string }).code });
      return reply(401, { error: "unauthorized" });
    }) as unknown as typeof fetch;
    let current = CREDENTIAL;
    const refused = vi.fn((credential: string) => { if (credential === CREDENTIAL) current = NEW; return true; });
    const access = { current: () => ({ relay: RELAY, credential: current }), ensure: async () => {}, refused };
    const signIn = createEmailSignIn({ allow: LISTS, env: {}, fetchImpl, mailThroughSeira: () => true, pushAccess: () => access });
    expect(await signIn.start("ada@corp.test")).toEqual({ ok: true });
    await vi.waitFor(() => expect(console.warn).toHaveBeenCalled());
    expect(refused.mock.calls).toEqual([[CREDENTIAL], [NEW]]);
    expect(calls.map((call) => call.authorization)).toEqual([`Bearer ${CREDENTIAL}`, `Bearer ${NEW}`]);
    expect(await signIn.verify("ada@corp.test", calls[0]!.code)).toMatchObject({ ok: false, status: 401 });
  });

  it("picks the email language from the first Accept-Language tag", () => {
    expect(mailLanguage("pt-BR,pt;q=0.9,en;q=0.8")).toBe("pt-br");
    expect(mailLanguage("id-ID,id;q=0.9")).toBe("id");
    expect(mailLanguage("de-DE,pt;q=0.5")).toBe("en");
    expect(mailLanguage(undefined)).toBe("en");
  });
});

describe("the switch never takes over a working account service", () => {
  const accountEnv = { SEIRA_CONTROL_PLANE_URL: "https://accounts.example.test" };
  const accountClient = (calls: string[]): ControlPlaneClient => ({
    requestOTP: async (email: string) => { calls.push(`otp ${email}`); },
    accounts: async () => "better-auth",
    verifyOTP: async (email: string) => ({ accountToken: "t", user: { id: "user_account_1", email } }),
    signOut: async () => undefined,
  }) as unknown as ControlPlaneClient;

  it("AC-14 sends codes through the account service, makes no relay call and gives the account user id", async () => {
    const accountCalls: string[] = [];
    const relayCalls: string[] = [];
    const withClient = createEmailSignIn({
      allow: LISTS, env: accountEnv, client: accountClient(accountCalls),
      fetchImpl: (async (url: string) => { relayCalls.push(String(url)); return reply(202); }) as unknown as typeof fetch,
      mailThroughSeira: () => true, pushAccess: () => ({ current: () => ({ relay: RELAY, credential: CREDENTIAL }), ensure: async () => {}, refused: () => false }),
    });
    expect(withClient.accountsReady?.()).toBe(true);
    expect(await withClient.start("ada@corp.test")).toEqual({ ok: true });
    expect(accountCalls).toEqual(["otp ada@corp.test"]);
    expect(await withClient.verify("ada@corp.test", "12345678")).toEqual({ ok: true, email: "ada@corp.test", userId: "user_account_1", scopes: ["client"] });
    expect(relayCalls).toEqual([]);
  });

  it("AC-14 sends no relay call while the environment names an account service", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { signIn, calls } = setup(undefined, { env: accountEnv });
    await signIn.start("ada@corp.test");
    expect(calls.every((call) => new URL(call.url).origin !== RELAY)).toBe(true);
  });

  it("AC-14 offers the switch only with a relay and no account service", () => {
    const withAccounts = setup(undefined, { env: accountEnv }).signIn;
    const without = setup().signIn;
    expect(seiraMailOffered(withAccounts, RELAY)).toBe(false);
    expect(seiraMailOffered(without, RELAY)).toBe(true);
    expect(seiraMailOffered(without, "")).toBe(false);
  });

  it("AC-14 still uses the relay when there is no account service", async () => {
    const { signIn, calls } = setup();
    expect(await signIn.start("ada@corp.test")).toEqual({ ok: true });
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0]!.url).toBe(`${RELAY}${SIGN_IN_MAIL_PATH}`);
  });
});

describe("renewing the relay credential with the real access", () => {
  const dirs: string[] = [];
  afterEach(() => { for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true }); });
  const ENROLL = "/v1/push/enroll";
  const credentialOf = (n: number) => `seira_install_${String(n).padStart(22, "a")}.${String(n).padStart(43, "b")}`;

  function relay(options: { mailAnswers?: Array<number>; enrollFails?: boolean; origin?: string; seed?: string } = {}) {
    const dataDir = mkdtempSync(join(tmpdir(), "seira-mail-relay-"));
    dirs.push(dataDir);
    if (options.seed) writeFileSync(join(dataDir, PUSH_RELAY_FILE), options.seed);
    let clock = 1_700_000_000_000;
    vi.spyOn(performance, "now").mockImplementation(() => clock);
    let issued = 0;
    const calls: Array<{ url: string; authorization: string | null; redirect: string | undefined; body: string | undefined }> = [];
    const mailAnswers = [...(options.mailAnswers ?? [])];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      calls.push({ url, authorization: new Headers(init?.headers).get("authorization"), redirect: init?.redirect, body: init?.body === undefined ? undefined : String(init.body) });
      if (url.endsWith(ENROLL)) {
        if (options.enrollFails) return reply(503, { error: "unavailable" });
        issued += 1;
        return reply(201, { installationId: `inst_${issued}`, credential: credentialOf(issued), expiresAt: clock + 90 * 24 * 60 * 60_000 });
      }
      if (url.endsWith(SIGN_IN_MAIL_PATH)) return reply(mailAnswers.shift() ?? 202, mailAnswers.length === 0 ? { sent: true } : { error: "unauthorized" });
      return reply(404, {});
    }) as unknown as typeof fetch;
    const access = new PhonePushAccessSource({ dataDir, env: { SEIRA_PUSH_RELAY_URL: options.origin ?? RELAY }, fetchImpl, now: () => clock, log: () => undefined });
    const signIn = createEmailSignIn({ allow: LISTS, env: {}, fetchImpl, mailThroughSeira: () => true, pushAccess: () => access });
    return { signIn, calls, dataDir, advance: (ms: number) => { clock += ms; }, mailCalls: () => calls.filter((call) => call.url.endsWith(SIGN_IN_MAIL_PATH)) };
  }

  it("AC-15 drops a refused credential, and the next code goes out with the new one", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { signIn, calls, mailCalls, advance } = relay({ mailAnswers: [401, 202] });
    const warn = vi.mocked(console.warn);
    expect(await signIn.start("ada@corp.test")).toEqual({ ok: true });
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    expect(warn.mock.calls.join("\n")).not.toMatch(/ada@corp|seira_install_/);
    expect(mailCalls().map((call) => call.authorization)).toEqual([`Bearer ${credentialOf(1)}`]);
    advance(61_000);
    expect(await signIn.start("ada@corp.test")).toEqual({ ok: true });
    await vi.waitFor(() => expect(mailCalls()).toHaveLength(2));
    expect(mailCalls().map((call) => call.authorization)).toEqual([`Bearer ${credentialOf(1)}`, `Bearer ${credentialOf(2)}`]);
    expect(calls.filter((call) => call.url.endsWith(ENROLL))).toHaveLength(2);
    const body = JSON.parse(mailCalls()[1]!.body!) as { code: string };
    expect(await signIn.verify("ada@corp.test", body.code)).toMatchObject({ ok: true, userId: "email:ada@corp.test" });
  });

  it("AC-15 answers unavailable and keeps no code when renewal fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { signIn, mailCalls, calls } = relay({ mailAnswers: [401], enrollFails: true });
    const warn = vi.mocked(console.warn);
    // First enrol fails, so the server has no credential at all.
    expect(await signIn.start("ada@corp.test")).toEqual({ ok: true });
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    expect(mailCalls()).toHaveLength(0);
    expect(calls.every((call) => call.url.endsWith(ENROLL))).toBe(true);
    expect(await signIn.verify("ada@corp.test", "00000000")).toMatchObject({ ok: false, status: 401 });
  });

  it("AC-15 keeps no code when the credential was refused and renewal then fails", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    let failEnroll = false;
    const dataDir = mkdtempSync(join(tmpdir(), "seira-mail-relay-"));
    dirs.push(dataDir);
    const sentCodes: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = String(input);
      if (url.endsWith(ENROLL)) return failEnroll ? reply(503, {}) : reply(201, { installationId: "inst_1", credential: credentialOf(1), expiresAt: 1_700_000_000_000 + 90 * 24 * 60 * 60_000 });
      sentCodes.push((JSON.parse(String(init!.body)) as { code: string }).code);
      failEnroll = true;
      return reply(401, { error: "unauthorized" });
    }) as unknown as typeof fetch;
    const access = new PhonePushAccessSource({ dataDir, env: { SEIRA_PUSH_RELAY_URL: RELAY }, fetchImpl, now: () => 1_700_000_000_000, log: () => undefined });
    const signIn = createEmailSignIn({ allow: LISTS, env: {}, fetchImpl, mailThroughSeira: () => true, pushAccess: () => access });
    const warn = vi.mocked(console.warn);
    expect(await signIn.start("ada@corp.test")).toEqual({ ok: true });
    await vi.waitFor(() => expect(warn).toHaveBeenCalled());
    expect(warn.mock.calls.join("\n")).not.toMatch(/ada@corp|seira_install_|\d{8}/);
    expect(sentCodes).toHaveLength(1);
    expect(await signIn.verify("ada@corp.test", sentCodes[0]!)).toMatchObject({ ok: false, status: 401 });
  });

  it("AC-15 sends the credential only to the relay origin that issued it, and never follows a redirect", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const OTHER = "https://other-push.example.test";
    const OLD = `seira_install_${"x".repeat(22)}.${"y".repeat(43)}`;
    const saved = JSON.stringify({ version: 1, relay: RELAY, installationId: "inst_old", credential: OLD, expiresAt: 1_700_000_000_000 + 80 * 24 * 60 * 60_000 });
    const { signIn, calls, mailCalls } = relay({ origin: OTHER, seed: saved });
    expect(await signIn.start("ada@corp.test")).toEqual({ ok: true });
    await vi.waitFor(() => expect(mailCalls()).toHaveLength(1));
    for (const call of calls) {
      expect(new URL(call.url).origin).toBe(OTHER);
      expect(call.authorization ?? "").not.toContain(OLD);
    }
    expect(mailCalls()).toHaveLength(1);
    expect(mailCalls()[0]!.authorization).toBe(`Bearer ${credentialOf(1)}`);
    expect(mailCalls()[0]!.redirect).toBe("error");
  });
});
