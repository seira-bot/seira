import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { GOOGLE_IDENTITY_SCOPES, GOOGLE_OAUTH, GOOGLE_SERVICES } from "../../shared/google-app.ts";
import { startGoogleFake, type GoogleFailure, type GoogleFake, type GoogleRoute } from "./google-fake.ts";

const REDIRECT = "http://127.0.0.1:49152/callback";
const DRIVE = GOOGLE_SERVICES.drive.scopes[0];
const MEET = GOOGLE_SERVICES.meet.scopes[0];
const EMAIL = "https://www.googleapis.com/auth/userinfo.email";
const FAILURES: GoogleFailure[] = [401, 403, 429, 500, 502, 503, 504, "invalid_grant", "invalid_client", "unauthorized_client", "admin_policy_enforced"];
const statusOf = (failure: GoogleFailure) => (typeof failure === "number" ? failure : failure === "invalid_client" ? 401 : 400);

let fake: GoogleFake;
beforeEach(async () => { fake = await startGoogleFake(); });
afterEach(async () => {
  vi.restoreAllMocks();
  await fake.close();
});

function authorization(overrides: Record<string, string | null> = {}) {
  const verifier = randomBytes(32).toString("base64url");
  const url = new URL(GOOGLE_OAUTH.authorizationEndpoint);
  const params: Record<string, string | null> = {
    client_id: fake.clientId,
    redirect_uri: REDIRECT,
    response_type: "code",
    scope: [...GOOGLE_IDENTITY_SCOPES, DRIVE, MEET].join(" "),
    state: "state-1",
    code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    code_challenge_method: "S256",
    ...overrides,
  };
  for (const [key, value] of Object.entries(params)) if (value !== null) url.searchParams.set(key, value);
  return { url, verifier };
}

async function post(endpoint: string, form: Record<string, string>) {
  const response = await fake.fetch(endpoint, { method: "POST", body: new URLSearchParams(form), redirect: "error" });
  const text = await response.text();
  const body = response.headers.get("content-type")?.startsWith("application/json") ? JSON.parse(text) : null;
  return { status: response.status, body, headers: response.headers };
}

const exchange = (code: string, verifier: string, extra: Record<string, string> = {}) => post(GOOGLE_OAUTH.tokenEndpoint, {
  grant_type: "authorization_code", client_id: fake.clientId, redirect_uri: REDIRECT, code, code_verifier: verifier, ...extra,
});
const refresh = (token: string) => post(GOOGLE_OAUTH.tokenEndpoint, { grant_type: "refresh_token", client_id: fake.clientId, refresh_token: token });
const revoke = (token: string) => post(GOOGLE_OAUTH.revocationEndpoint, { token });

async function signIn() {
  const { url, verifier } = authorization();
  const { redirect } = await fake.consent(url);
  return (await exchange(redirect!.searchParams.get("code")!, verifier)).body as { access_token: string; refresh_token: string; id_token: string; scope: string };
}

const claims = (token: string) => JSON.parse(Buffer.from(token.split(".")[1]!, "base64url").toString("utf8"));

describe("Google fake", () => {
  it("signs in, refreshes and revokes", async () => {
    const { url, verifier } = authorization();
    const consent = await fake.consent(url);
    expect(consent.status).toBe(302);
    expect(consent.redirect!.searchParams.get("state")).toBe("state-1");
    expect(consent.redirect!.searchParams.get("iss")).toBe("https://accounts.google.com");
    const signedIn = await exchange(consent.redirect!.searchParams.get("code")!, verifier);
    expect(signedIn.status).toBe(200);
    expect(claims(signedIn.body.id_token)).toMatchObject({ iss: GOOGLE_OAUTH.issuer, aud: fake.clientId, sub: fake.account.sub });
    const renewed = await refresh(signedIn.body.refresh_token);
    expect(renewed.status).toBe(200);
    expect(renewed.body).not.toHaveProperty("refresh_token");
    expect(fake.isValidAccessToken(renewed.body.access_token)).toBe(true);
    expect((await revoke(signedIn.body.refresh_token)).status).toBe(200);
    expect(fake.isValidAccessToken(renewed.body.access_token)).toBe(false);
    expect((await refresh(signedIn.body.refresh_token)).body).toEqual({ error: "invalid_grant" });
    expect((await revoke(signedIn.body.refresh_token)).status).toBe(400);
  });

  it("tells accounts apart by sub, not by address", async () => {
    const first = await signIn();
    fake.account = { sub: "100000000000000000002", email: fake.account.email };
    const second = await signIn();
    expect(claims(first.id_token).sub).not.toBe(claims(second.id_token).sub);
    await revoke(first.refresh_token);
    expect((await refresh(second.refresh_token)).status).toBe(200);
  });

  it("grants only the scopes the person ticked", async () => {
    fake.declinedScopes = [MEET];
    const tokens = await signIn();
    expect(tokens.scope.split(" ")).toEqual([...GOOGLE_IDENTITY_SCOPES, DRIVE, EMAIL]);
    expect((await refresh(tokens.refresh_token)).body.scope).toBe(tokens.scope);
  });

  it("names no address scope when the address is declined", async () => {
    fake.declinedScopes = ["email"];
    expect((await signIn()).scope.split(" ")).toEqual(["openid", DRIVE, MEET]);
  });

  it("reports a refusal when the person ticks nothing", async () => {
    fake.declinedScopes = [...GOOGLE_IDENTITY_SCOPES, DRIVE, MEET];
    const { redirect } = await fake.consent(authorization().url);
    expect(redirect!.searchParams.get("error")).toBe("access_denied");
    expect(redirect!.searchParams.has("code")).toBe(false);
  });

  it("can leave out or forge iss and state, once", async () => {
    fake.nextRedirect({ iss: null });
    expect((await fake.consent(authorization().url)).redirect!.searchParams.has("iss")).toBe(false);
    fake.nextRedirect({ iss: "https://issuer.invalid", state: "other" });
    const forged = (await fake.consent(authorization().url)).redirect!;
    expect([forged.searchParams.get("iss"), forged.searchParams.get("state")]).toEqual(["https://issuer.invalid", "other"]);
    expect((await fake.consent(authorization().url)).redirect!.searchParams.get("iss")).toBe(GOOGLE_OAUTH.issuer);
  });

  it.each([
    ["state", null],
    ["code_challenge", null],
    ["code_challenge", "too-short"],
    ["code_challenge_method", "plain"],
    ["redirect_uri", "http://app.invalid/callback"],
    ["client_id", "someone-else"],
  ])("shows an error page for a bad %s", async (key, value) => {
    const answer = await fake.consent(authorization({ [key]: value }).url);
    expect(answer.redirect).toBeNull();
    expect(answer.status).toBeGreaterThanOrEqual(400);
  });

  it("spends a code once and only with its verifier", async () => {
    const first = authorization();
    const code = (await fake.consent(first.url)).redirect!.searchParams.get("code")!;
    expect((await exchange(code, "wrong-verifier")).body).toEqual({ error: "invalid_grant" });
    expect((await exchange(code, first.verifier)).body).toEqual({ error: "invalid_grant" });
  });

  it.each(["", "v", "a".repeat(42), "a".repeat(129)])("refuses a verifier of the wrong length (%#)", async (verifier) => {
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    const { redirect } = await fake.consent(authorization({ code_challenge: challenge }).url);
    expect((await exchange(redirect!.searchParams.get("code")!, verifier)).body).toEqual({ error: "invalid_grant" });
  });

  it("can forge the claims of the next ID token", async () => {
    fake.nextIdToken({ iss: "https://issuer.invalid", aud: "someone-else", exp: 1 });
    expect(claims((await signIn()).id_token)).toMatchObject({ iss: "https://issuer.invalid", aud: "someone-else", exp: 1 });
    expect(claims((await signIn()).id_token)).toMatchObject({ iss: GOOGLE_OAUTH.issuer, aud: fake.clientId });
  });

  it("does not follow the consent redirect off this computer", async () => {
    const response = await fake.fetch(authorization({ redirect_uri: "https://app.invalid/callback" }).url);
    expect(response.status).toBe(302);
    expect(new URL(response.headers.get("location")!).hostname).toBe("app.invalid");
  });

  it("requires the client secret when it has one", async () => {
    await fake.close();
    fake = await startGoogleFake({ clientSecret: "fake-secret" });
    const { url, verifier } = authorization();
    const code = (await fake.consent(url)).redirect!.searchParams.get("code")!;
    expect((await exchange(code, verifier)).body).toEqual({ error: "invalid_client" });
    expect((await exchange(code, verifier, { client_secret: "fake-secret" })).status).toBe(200);
  });

  it.each(FAILURES)("fails each route with %s, once and without side effects", async (failure) => {
    const tokens = await signIn();
    const calls: Record<Exclude<GoogleRoute, "authorize">, () => ReturnType<typeof post>> = {
      token: async () => {
        const { url, verifier } = authorization();
        const code = (await fake.consent(url)).redirect!.searchParams.get("code")!;
        const failed = await exchange(code, verifier);
        expect((await exchange(code, verifier)).status).toBe(200);
        return failed;
      },
      refresh: () => refresh(tokens.refresh_token),
      revoke: () => revoke(tokens.refresh_token),
    };
    for (const route of ["token", "refresh", "revoke"] as const) {
      fake.failNext(route, failure);
      const answer = await calls[route]();
      expect(answer.status).toBe(statusOf(failure));
      if (typeof failure === "string") expect(answer.body).toEqual({ error: failure });
      if (failure === 429) expect(answer.headers.get("retry-after")).toBe("30");
      expect(fake.hasGrant(fake.account.sub)).toBe(true);
    }
    expect((await refresh(tokens.refresh_token)).status).toBe(200);
    fake.failNext("authorize", failure);
    const refused = await fake.consent(authorization().url);
    if (typeof failure === "number") {
      expect([refused.status, refused.redirect]).toEqual([failure, null]);
    } else {
      expect(refused.redirect!.searchParams.get("error")).toBe(failure);
      expect(refused.redirect!.searchParams.has("code")).toBe(false);
    }
    expect((await fake.consent(authorization().url)).redirect!.searchParams.has("code")).toBe(true);
  });

  it("only reaches this computer", async () => {
    await fake.close();
    const network = vi.spyOn(globalThis, "fetch");
    fake = await startGoogleFake();
    await signIn();
    expect(network.mock.calls.length).toBeGreaterThan(0);
    for (const [input] of network.mock.calls) expect(new URL(String(input)).hostname).toBe("127.0.0.1");
    await expect(fake.fetch("https://www.googleapis.com/drive/v3/files")).rejects.toThrow("does not serve");
  });
});

describe("Google hosts in the product", () => {
  const root = join(dirname(fileURLToPath(import.meta.url)), "..", "..");

  it("are fixed", () => {
    expect(Object.isFrozen(GOOGLE_OAUTH)).toBe(true);
    expect(GOOGLE_OAUTH).toEqual({
      issuer: "https://accounts.google.com",
      authorizationEndpoint: "https://accounts.google.com/o/oauth2/v2/auth",
      tokenEndpoint: "https://oauth2.googleapis.com/token",
      revocationEndpoint: "https://oauth2.googleapis.com/revoke",
    });
  });

  it("never load the fake outside tests", () => {
    const shipped = ["server", "shared", "electron", "src"].flatMap((top) =>
      readdirSync(join(root, top), { recursive: true, encoding: "utf8" })
        .map((file) => join(root, top, file))
        .filter((file) => /\.(ts|tsx|mjs|cjs|js)$/.test(file) && !/\.(test|node-test)\./.test(file) && !/[\\/](testing|node_modules)[\\/]/.test(file)),
    );
    expect(shipped.length).toBeGreaterThan(100);
    const loading = shipped.filter((file) => readFileSync(file, "utf8").includes("google-fake"));
    expect(loading.map((file) => relative(root, file))).toEqual([]);
  });
});
