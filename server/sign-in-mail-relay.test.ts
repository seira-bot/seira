import { afterEach, describe, expect, it, vi } from "vitest";

import { createEmailSignIn } from "./account-signin.ts";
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
    expect(calls).toHaveLength(1);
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
    expect(calls).toHaveLength(1);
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
    [403, { error: "mail_stopped" }, 409, /turned off sign-in codes/, "403 mail_stopped"],
    [429, { error: "rate_limited" }, 429, /too many attempts/, "429 rate_limited"],
    [503, { error: "mail_unavailable" }, 502, /could not be reached/, "503 mail_unavailable"],
    [502, { error: "mail_failed" }, 502, /could not be reached/, "502 mail_failed"],
  ])("AC-13 answers %i as a plain user error and logs only the status and code", async (status, body, expected, words, logged) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { signIn, calls } = setup(() => reply(status, body, status === 429 ? { "retry-after": "60" } : {}));
    const result = await signIn.start("ada@corp.test");
    expect(result).toMatchObject({ ok: false, status: expected });
    expect(result.ok ? "" : result.error).toMatch(words);
    expect(result.ok ? "" : result.error).not.toMatch(/relay|https?:|\/v1|503|403/);
    const lines = warn.mock.calls.map((call) => call.join(" ")).join("\n");
    expect(lines).toContain(logged);
    expect(lines).not.toContain("ada@corp.test");
    expect(lines).not.toContain(sent(calls).code);
    expect(lines).not.toContain(CREDENTIAL);
    // A failed delivery leaves no code to guess.
    expect(await signIn.verify("ada@corp.test", sent(calls).code)).toMatchObject({ ok: false, status: 401 });
  });

  it("AC-13 answers unavailable when the relay cannot be reached or the server has no credential", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => undefined);
    const { signIn } = setup(() => { throw new Error("offline"); });
    expect(await signIn.start("ada@corp.test")).toMatchObject({ ok: false, status: 502 });
    const none = createEmailSignIn({ allow: LISTS, env: {}, mailThroughSeira: () => true, pushAccess: () => ({ current: () => null, ensure: async () => {}, refused: () => false }) });
    expect(await none.start("ada@corp.test")).toMatchObject({ ok: false, status: 502 });
  });

  it("enrolls again and retries once when the relay refuses the saved credential", async () => {
    const answers = [reply(401, { error: "unauthorized" }), reply(202, { sent: true })];
    const { signIn, calls, access } = setup(() => answers.shift()!);
    access.refused.mockReturnValueOnce(true);
    expect(await signIn.start("ada@corp.test")).toEqual({ ok: true });
    expect(calls).toHaveLength(2);
  });

  it("picks the email language from the first Accept-Language tag", () => {
    expect(mailLanguage("pt-BR,pt;q=0.9,en;q=0.8")).toBe("pt-br");
    expect(mailLanguage("id-ID,id;q=0.9")).toBe("id");
    expect(mailLanguage("de-DE,pt;q=0.5")).toBe("en");
    expect(mailLanguage(undefined)).toBe("en");
  });
});
