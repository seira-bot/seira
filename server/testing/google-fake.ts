// Google's OAuth endpoints for tests. Product code keeps the real hosts: hand it `fetch` from here, and play the
// person's browser with `consent`.
import { createHash, randomBytes } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

import { GOOGLE_OAUTH } from "../../shared/google-app.ts";

export type GoogleRoute = "authorize" | "token" | "refresh" | "revoke";
export type GoogleOAuthError = "invalid_grant" | "invalid_client" | "unauthorized_client" | "admin_policy_enforced";
export type GoogleFailure = 401 | 403 | 429 | 500 | 502 | 503 | 504 | GoogleOAuthError;

export interface GoogleAccount {
  sub: string;
  email: string;
}

export interface GoogleFakeOptions {
  clientId?: string;
  /** when set, /token refuses a request without it */
  clientSecret?: string;
  /** seconds until an access token expires */
  expiresIn?: number;
}

export interface GoogleFake {
  clientId: string;
  /** who signs in at the next consent */
  account: GoogleAccount;
  /** scopes the person leaves unticked; declining every one is a refusal */
  declinedScopes: string[];
  requests: { route: GoogleRoute; params: URLSearchParams }[];
  /** Serves the fixed Google endpoints from this fake and refuses every other address. */
  fetch: typeof fetch;
  /** Opens an authorization URL; `redirect` is where the browser would be sent, null on an error page. */
  consent(authorizationUrl: string | URL): Promise<{ status: number; redirect: URL | null; body: string }>;
  /** Queued: each call fails one more request on that route, and a failed request changes nothing. */
  failNext(route: GoogleRoute, failure: GoogleFailure): void;
  /** Tamper with the next redirect: `iss: null` leaves it out. */
  nextRedirect(changes: { iss?: string | null; state?: string }): void;
  /** Tamper with the claims of the next ID token. */
  nextIdToken(claims: { iss?: string; aud?: string; exp?: number }): void;
  isValidAccessToken(token: string): boolean;
  hasGrant(sub: string): boolean;
  close(): Promise<void>;
}

interface Grant {
  account: GoogleAccount;
  clientId: string;
  scopes: string[];
}

interface Code extends Grant {
  challenge: string;
  redirectUri: string;
}

// RFC 7636: an S256 challenge is 43 characters, a verifier 43 to 128.
const CHALLENGE = /^[A-Za-z0-9_-]{43}$/;
const VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

// Google names the granted address scope in full, next to the short name that was asked for.
const grantedScope = (scopes: string[]) =>
  (scopes.includes("email") ? [...scopes, "https://www.googleapis.com/auth/userinfo.email"] : scopes).join(" ");

// Google's documents give no status for these; this follows RFC 6749 §5.2.
const errorStatus = (error: GoogleOAuthError) => (error === "invalid_client" ? 401 : 400);

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (chunk: string) => { body += chunk; });
    req.on("end", () => resolve(body));
  });
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.writeHead(status, { "content-type": "application/json", ...headers }).end(JSON.stringify(body));
}

function sendFailure(res: ServerResponse, failure: GoogleFailure): void {
  if (typeof failure === "string") return json(res, errorStatus(failure), { error: failure });
  // A gateway in front of an API can answer 5xx with a page instead of JSON.
  if (failure >= 500) {
    res.writeHead(failure, { "content-type": "text/html" }).end("<html><body>Server Error</body></html>");
    return;
  }
  json(res, failure, { error: `http_${failure}` }, failure === 429 ? { "retry-after": "30" } : {});
}

/** Unsigned on purpose: a client that gets it straight from the token endpoint checks the claims. */
function idToken(grant: Grant, changes: object): string {
  const now = Math.floor(Date.now() / 1000);
  const part = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  const claims = { iss: GOOGLE_OAUTH.issuer, aud: grant.clientId, sub: grant.account.sub, email: grant.account.email, email_verified: true, iat: now, exp: now + 3600, ...changes };
  return `${part({ alg: "RS256", typ: "JWT" })}.${part(claims)}.fake-signature`;
}

function isRedirectUri(value: string): boolean {
  if (!URL.canParse(value)) return false;
  const url = new URL(value);
  return !url.hash && (url.protocol === "https:" || (url.protocol === "http:" && ["127.0.0.1", "[::1]", "localhost"].includes(url.hostname)));
}

export async function startGoogleFake(options: GoogleFakeOptions = {}): Promise<GoogleFake> {
  const clientId = options.clientId ?? "fake-client.apps.googleusercontent.com";
  const expiresIn = options.expiresIn ?? 3600;
  const networkFetch = globalThis.fetch;
  const codes = new Map<string, Code>();
  const refreshTokens = new Map<string, Grant>();
  const accessTokens = new Map<string, { sub: string; expiresAt: number }>();
  const failures: Record<GoogleRoute, GoogleFailure[]> = { authorize: [], token: [], refresh: [], revoke: [] };
  let tamper: { iss?: string | null; state?: string } = {};
  let tamperClaims = {};
  let base = "";
  const secret = (prefix: string) => `${prefix}${randomBytes(18).toString("base64url")}`;

  const accessResponse = (grant: Grant) => {
    const token = secret("ya29.fake-");
    accessTokens.set(token, { sub: grant.account.sub, expiresAt: Date.now() + expiresIn * 1000 });
    return { access_token: token, expires_in: expiresIn, token_type: "Bearer", scope: grantedScope(grant.scopes) };
  };

  const clientRefused = (req: IncomingMessage, form: URLSearchParams): boolean => {
    let id = form.get("client_id");
    let key = form.get("client_secret");
    const header = req.headers.authorization;
    if (header?.startsWith("Basic ")) {
      const [user = "", password = ""] = Buffer.from(header.slice(6), "base64").toString("utf8").split(":");
      id = decodeURIComponent(user);
      key = decodeURIComponent(password);
    }
    return id !== clientId || (options.clientSecret !== undefined && key !== options.clientSecret);
  };

  const authorize = (res: ServerResponse, params: URLSearchParams): void => {
    const page = (status: number, error: string) => {
      res.writeHead(status, { "content-type": "text/html" }).end(`<html><body>Error ${status}: ${error}</body></html>`);
    };
    const failure = failures.authorize.shift();
    if (typeof failure === "number") return page(failure, `http_${failure}`);
    // Google shows these to the person and does not send the browser back to the app.
    if (params.get("client_id") !== clientId) return page(401, "invalid_client");
    const redirectUri = params.get("redirect_uri") ?? "";
    if (!isRedirectUri(redirectUri)) return page(400, "redirect_uri_mismatch");
    const state = params.get("state");
    const challenge = params.get("code_challenge");
    const requested = (params.get("scope") ?? "").split(" ").filter(Boolean);
    if (params.get("response_type") !== "code" || !state || !CHALLENGE.test(challenge ?? "") || params.get("code_challenge_method") !== "S256" || requested.length === 0) {
      return page(400, "invalid_request");
    }
    const redirect = new URL(redirectUri);
    const iss = tamper.iss === undefined ? GOOGLE_OAUTH.issuer : tamper.iss;
    redirect.searchParams.set("state", tamper.state ?? state);
    if (iss !== null) redirect.searchParams.set("iss", iss);
    tamper = {};
    const declined = new Set(fake.declinedScopes);
    const scopes = requested.filter((one) => !declined.has(one));
    // A named error comes back to the app as RFC 6749 §4.1.2.1 has it; Google may show some of them on its own page.
    const refusal = failure ?? (scopes.length === 0 ? "access_denied" : undefined);
    if (refusal) {
      redirect.searchParams.set("error", refusal);
    } else {
      const code = secret("4/0fake-");
      codes.set(code, { account: { ...fake.account }, clientId, scopes, challenge: challenge!, redirectUri });
      redirect.searchParams.set("code", code);
      redirect.searchParams.set("scope", grantedScope(scopes));
    }
    res.writeHead(302, { location: redirect.toString() }).end();
  };

  const exchange = (res: ServerResponse, form: URLSearchParams): void => {
    const code = form.get("code") ?? "";
    const pending = codes.get(code);
    codes.delete(code);
    const verifier = form.get("code_verifier") ?? "";
    const challenge = createHash("sha256").update(verifier).digest("base64url");
    if (!pending || !VERIFIER.test(verifier) || pending.challenge !== challenge || pending.redirectUri !== form.get("redirect_uri")) {
      return json(res, 400, { error: "invalid_grant" });
    }
    const grant: Grant = { account: pending.account, clientId: pending.clientId, scopes: pending.scopes };
    const refreshToken = secret("1//fake-");
    refreshTokens.set(refreshToken, grant);
    const identity = grant.scopes.includes("openid") ? { id_token: idToken(grant, tamperClaims) } : {};
    tamperClaims = {};
    json(res, 200, { ...accessResponse(grant), refresh_token: refreshToken, ...identity });
  };

  // Revoking either kind of token ends everything the account granted to the project.
  const revoke = (res: ServerResponse, token: string): void => {
    const sub = refreshTokens.get(token)?.account.sub ?? accessTokens.get(token)?.sub;
    if (!sub) return json(res, 400, { error: "invalid_token" });
    for (const [key, grant] of refreshTokens) if (grant.account.sub === sub) refreshTokens.delete(key);
    for (const [key, access] of accessTokens) if (access.sub === sub) accessTokens.delete(key);
    json(res, 200, {});
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", base);
    if (req.method === "GET" && url.pathname === new URL(GOOGLE_OAUTH.authorizationEndpoint).pathname) {
      fake.requests.push({ route: "authorize", params: url.searchParams });
      return authorize(res, url.searchParams);
    }
    const form = new URLSearchParams(await readBody(req));
    if (req.method === "POST" && url.pathname === new URL(GOOGLE_OAUTH.tokenEndpoint).pathname) {
      const grantType = form.get("grant_type");
      if (grantType !== "authorization_code" && grantType !== "refresh_token") return json(res, 400, { error: "unsupported_grant_type" });
      const route = grantType === "refresh_token" ? "refresh" : "token";
      fake.requests.push({ route, params: form });
      const failure = failures[route].shift();
      if (failure !== undefined) return sendFailure(res, failure);
      if (clientRefused(req, form)) return json(res, 401, { error: "invalid_client" });
      if (route === "token") return exchange(res, form);
      const grant = refreshTokens.get(form.get("refresh_token") ?? "");
      return grant ? json(res, 200, accessResponse(grant)) : json(res, 400, { error: "invalid_grant" });
    }
    if (req.method === "POST" && url.pathname === new URL(GOOGLE_OAUTH.revocationEndpoint).pathname) {
      const token = form.get("token") ?? url.searchParams.get("token") ?? "";
      fake.requests.push({ route: "revoke", params: new URLSearchParams({ token }) });
      const failure = failures.revoke.shift();
      return failure === undefined ? revoke(res, token) : sendFailure(res, failure);
    }
    json(res, 404, { error: "not_found" });
  };

  const server = createServer((req, res) => {
    void handle(req, res).catch(() => {
      if (!res.headersSent) res.writeHead(500);
      res.end();
    });
  });

  const served = new Set<string>([GOOGLE_OAUTH.authorizationEndpoint, GOOGLE_OAUTH.tokenEndpoint, GOOGLE_OAUTH.revocationEndpoint]);
  const fakeFetch: typeof fetch = async (input, init) => {
    const request = new Request(input, init);
    const url = new URL(request.url);
    if (!served.has(`${url.origin}${url.pathname}`)) throw new TypeError(`The Google fake does not serve ${url.origin}${url.pathname}`);
    return networkFetch(`${base}${url.pathname}${url.search}`, {
      method: request.method,
      headers: request.headers,
      body: request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer(),
      // Following a redirect would leave the fake, for whatever host the redirect names.
      redirect: request.redirect === "follow" ? "manual" : request.redirect,
      signal: request.signal,
    });
  };

  const fake: GoogleFake = {
    clientId,
    account: { sub: "100000000000000000001", email: "person@example.com" },
    declinedScopes: [],
    requests: [],
    fetch: fakeFetch,
    consent: async (authorizationUrl) => {
      const response = await fakeFetch(authorizationUrl, { redirect: "manual" });
      const location = response.headers.get("location");
      return { status: response.status, redirect: location ? new URL(location) : null, body: await response.text() };
    },
    failNext: (route, failure) => { failures[route].push(failure); },
    nextRedirect: (changes) => { tamper = changes; },
    nextIdToken: (claims) => { tamperClaims = claims; },
    isValidAccessToken: (token) => (accessTokens.get(token)?.expiresAt ?? 0) > Date.now(),
    hasGrant: (sub) => [...refreshTokens.values()].some((grant) => grant.account.sub === sub),
    close: () => new Promise((resolve) => { server.close(() => resolve()); server.closeAllConnections(); }),
  };

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return fake;
}
