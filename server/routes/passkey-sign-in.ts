// Sign in with a passkey: POST /api/auth/passkey/options makes a challenge for this browser, POST /api/auth/passkey/verify
// answers it. The routes need no mail server and no Seira service. The list of who may sign in decides the scopes each time.
import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { allowedScopes, type SignInAllowList } from "../account-signin.ts";
import { json, readBody } from "../harness/http.ts";
import type { PasskeyStore } from "../passkeys.ts";
import type { PeopleLimit } from "../people-limit.ts";
import { labelFromUserAgent, parseCookies, requestSource, sessionCookieHeaders } from "../request-auth.ts";
import { cookieMaxAgeSeconds, SESSION_MAX_AGE_MS, type SessionRegistry } from "../sessions.ts";
import { withLogCode } from "../log-code.ts";
import { refusalBody, userError } from "../user-errors.ts";
import { trustedRp, verifyAssertion } from "../webauthn.ts";

export const SIGN_IN_COOKIE = "seira_passkey_attempt";
export const ADD_COOKIE = "seira_passkey_add";
export const CHALLENGE_TTL_MS = 5 * 60_000;
export const MAX_OPEN_CHALLENGES = 1000;
export const MAX_CHALLENGES_PER_SOURCE = 20;

export interface PasskeyChallenge {
  challenge: string;
  kind: "signIn" | "add";
  email?: string;
  sessionId?: string;
  origin: string;
  rpId: string;
  at: number;
  source: string;
}

export const MAX_OPTION_REQUESTS = 30;
export const OPTION_WINDOW_MS = 5 * 60_000;

export function createPasskeyChallenges(options: { now?: () => number; max?: number; ttlMs?: number; perSource?: number; maxRequests?: number; windowMs?: number } = {}) {
  const now = options.now ?? (() => performance.now());
  const max = options.max ?? MAX_OPEN_CHALLENGES;
  const ttlMs = options.ttlMs ?? CHALLENGE_TTL_MS;
  const perSource = options.perSource ?? MAX_CHALLENGES_PER_SOURCE;
  const maxRequests = options.maxRequests ?? MAX_OPTION_REQUESTS;
  const windowMs = options.windowMs ?? OPTION_WINDOW_MS;
  const pools: Record<PasskeyChallenge["kind"], Map<string, PasskeyChallenge>> = { signIn: new Map(), add: new Map() };
  const requests = new Map<string, number[]>();
  const keyOf = (token: string) => createHash("sha256").update(token).digest("hex");
  const prune = (pool: Map<string, PasskeyChallenge>) => {
    for (const [key, entry] of pool) if (now() - entry.at >= ttlMs) pool.delete(key);
  };
  return {
    /** Counts one request for options. False once the source made the limit in the window; every request counts, a replacing one too. */
    allowOptions(source: string): boolean {
      const at = now();
      for (const [key, times] of requests) {
        const recent = times.filter((time) => at - time < windowMs);
        if (recent.length) requests.set(key, recent);
        else requests.delete(key);
      }
      const times = requests.get(source) ?? [];
      if (times.length >= maxRequests) return false;
      times.push(at);
      requests.set(source, times);
      return true;
    },
    /** `replaces`: the token this browser holds from its last request; that challenge ends first, so a retry takes no extra place.
     * Null when this source already holds its share. A full pool drops its oldest challenge. */
    give(input: Omit<PasskeyChallenge, "challenge" | "at"> & { replaces?: string }): { token: string; challenge: string } | null {
      const { replaces, ...fields } = input;
      const open = pools[fields.kind];
      prune(open);
      if (replaces) {
        const old = keyOf(replaces);
        if (open.get(old)?.source === fields.source) open.delete(old);
      }
      if ([...open.values()].filter((entry) => entry.source === fields.source).length >= perSource) return null;
      while (open.size >= max) open.delete(open.keys().next().value as string);
      const token = randomBytes(32).toString("base64url");
      const challenge = randomBytes(32).toString("base64url");
      open.set(keyOf(token), { ...fields, challenge, at: now() });
      return { token, challenge };
    },
    /** Every look is the only look: the challenge is gone whether the answer is right or not. */
    take(token: string | undefined): PasskeyChallenge | undefined {
      if (!token) return undefined;
      const key = keyOf(token);
      for (const pool of Object.values(pools)) {
        prune(pool);
        const entry = pool.get(key);
        pool.delete(key);
        if (entry) return entry;
      }
      return undefined;
    },
    size: (kind?: PasskeyChallenge["kind"]) => (kind ? pools[kind].size : pools.signIn.size + pools.add.size),
  };
}

export type PasskeyChallenges = ReturnType<typeof createPasskeyChallenges>;

export interface PasskeySignInDeps {
  cloudHome: boolean;
  /** Passkeys work on this server: not a Cloud home, Team Cloud or hosted workspace, the lists name somebody, and an https address is trusted. */
  offered(): boolean;
  /** The https origins this server trusts for passkeys. */
  origins(): string[];
  store: Pick<PasskeyStore, "find" | "touch">;
  challenges: Pick<PasskeyChallenges, "give" | "take" | "allowOptions">;
  sessions: Pick<SessionRegistry, "attemptAllowed" | "noteFailure" | "clearFailures" | "issue">;
  people: Pick<PeopleLimit, "admit" | "wasRemoved">;
  lists(): SignInAllowList;
  cookieName: string;
  environment(): unknown;
  now?: () => number;
}

/** The same answer for a source or a server that holds too many open challenges. */
export const tooManyChallenges = () => userError("serverError.signIn.tooMany", { seconds: 60 });

const notAllowed = () => refusalBody(userError("serverError.email.notAllowed"));
const workspaceFull = () => ({ ...userError("serverError.email.workspaceFull"), code: "workspace_full" });

export const attemptCookie = (name: string, token: string, path: string, maxAge = CHALLENGE_TTL_MS / 1000) =>
  `${name}=${token}; Path=${path}; HttpOnly; SameSite=Strict; Secure; Max-Age=${maxAge}`;

export const requestOriginHeader = (req: IncomingMessage): string | undefined => {
  const value = req.headers.origin;
  return Array.isArray(value) ? value[0] : value;
};

export async function passkeySignInRoute(deps: PasskeySignInDeps, req: IncomingMessage, res: ServerResponse, path: string, method: string): Promise<boolean> {
  if (method !== "POST" || (path !== "/api/auth/passkey/options" && path !== "/api/auth/passkey/verify")) return false;
  if (deps.cloudHome) {
    json(res, 403, { ...userError("serverError.cloud.personal"), code: "cloud_personal" });
    return true;
  }
  if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) {
    json(res, 415, { error: "send the sign-in request as JSON (content-type: application/json)" });
    return true;
  }
  const notHere = () => {
    json(res, 404, userError("serverError.passkey.notHere"));
    return true;
  };
  if (!deps.offered()) return notHere();
  const source = requestSource(req);
  const allowed = deps.sessions.attemptAllowed(source);
  if (!allowed.ok) {
    json(res, 429, userError("serverError.signIn.tooMany", { seconds: Math.ceil(allowed.retryAfterMs / 1000) }));
    return true;
  }
  const rp = trustedRp(requestOriginHeader(req), deps.origins());
  if (!rp) return notHere();

  if (path === "/api/auth/passkey/options") {
    if (!deps.challenges.allowOptions(source)) {
      json(res, 429, tooManyChallenges());
      return true;
    }
    const replaces = parseCookies(typeof req.headers.cookie === "string" ? req.headers.cookie : undefined).get(SIGN_IN_COOKIE);
    const given = deps.challenges.give({ kind: "signIn", origin: rp.origin, rpId: rp.rpId, source, ...(replaces ? { replaces } : {}) });
    if (!given) {
      json(res, 429, tooManyChallenges());
      return true;
    }
    const { token, challenge } = given;
    res.setHeader("set-cookie", attemptCookie(SIGN_IN_COOKIE, token, "/api/auth/passkey"));
    json(res, 200, { options: { challenge, rpId: rp.rpId, timeout: CHALLENGE_TTL_MS, userVerification: "required", allowCredentials: [] } });
    return true;
  }

  const body = await readBody(req, 65_536);
  const token = parseCookies(typeof req.headers.cookie === "string" ? req.headers.cookie : undefined).get(SIGN_IN_COOKIE);
  const attempt = deps.challenges.take(token);
  const refuse = (reason: string, extra?: string) => {
    deps.sessions.noteFailure(source);
    const refused = userError("serverError.passkey.failed");
    console.warn(withLogCode(refused.errorCode, `passkey sign-in refused from ${source}: ${reason}`));
    if (extra) console.warn(extra);
    json(res, 401, refused);
    return true;
  };
  if (!attempt || attempt.kind !== "signIn") return refuse("no open challenge for this browser");
  if (attempt.origin !== rp.origin) return refuse("origin changed");
  const credential: unknown = body?.credential;
  const credentialId = typeof Object(credential).id === "string" ? String(Object(credential).id) : "";
  const found = credentialId ? deps.store.find(credentialId) : undefined;
  if (!found) return refuse("unknown passkey");
  if (found.credential.rpId !== attempt.rpId) return refuse("passkey belongs to another address");
  const checked = verifyAssertion({
    credential, expectedChallenge: attempt.challenge, origin: attempt.origin, rpId: attempt.rpId,
    stored: found.credential, expectedUserHandle: found.handle,
  });
  if (!checked.ok) {
    return refuse(checked.reason, checked.reason === "counter" ? "passkey sign counter did not increase; it may be a copy" : undefined);
  }
  const email = found.email;
  const scopes = allowedScopes(email, deps.lists());
  if (!scopes) {
    json(res, 403, notAllowed());
    return true;
  }
  if (deps.people.wasRemoved(email)) {
    deps.sessions.noteFailure(source);
    json(res, 403, notAllowed());
    return true;
  }
  if (deps.people.admit(email) === "full") {
    json(res, 403, workspaceFull());
    return true;
  }
  if (!deps.store.touch(found.credential.id, { signCount: checked.signCount, backedUp: checked.backedUp })) {
    json(res, 503, userError("serverError.passkey.saveFailed"));
    return true;
  }
  if ((deps.now ?? Date.now)() - found.credential.emailConfirmedAt > SESSION_MAX_AGE_MS) {
    json(res, 403, userError("serverError.passkey.emailAgain"));
    return true;
  }
  deps.sessions.clearFailures(source);
  const label = typeof body?.label === "string" ? body.label : "";
  const issued = deps.sessions.issue({
    label: label.trim() || labelFromUserAgent(req.headers["user-agent"]),
    scopes, userId: found.credential.userId, email, passkeyId: found.credential.id,
  });
  res.setHeader("set-cookie", [
    ...sessionCookieHeaders(deps.cookieName, issued.token, { secure: true, maxAgeSeconds: cookieMaxAgeSeconds(issued.session) }),
    attemptCookie(SIGN_IN_COOKIE, "", "/api/auth/passkey", 0),
  ]);
  json(res, 200, { session: issued.session, environment: deps.environment() });
  return true;
}
