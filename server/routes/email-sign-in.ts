import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import type { EmailSignIn } from "../account-signin.ts";
import { json, readBody } from "../harness/http.ts";
import type { PeopleLimit } from "../people-limit.ts";
import { normalizeAccountEmail } from "../../electron/control-plane-client.mjs";
import { labelFromUserAgent, parseCookies, requestOrigin, requestSource, sessionCookieHeaders } from "../request-auth.ts";
import { cookieMaxAgeSeconds, type SessionRegistry } from "../sessions.ts";
import { SIGNIN_CODE_TTL_MS } from "../sign-in-mail.ts";
import { mailLanguage } from "../sign-in-mail-relay.ts";
import { refusalBody, userError } from "../user-errors.ts";

const ATTEMPT_COOKIE = "seira_signin_attempt";

export function createSignInAttempts(options: { now?: () => number; max?: number; ttlMs?: number } = {}) {
  const now = options.now ?? (() => performance.now());
  const max = options.max ?? 1000;
  const ttlMs = options.ttlMs ?? SIGNIN_CODE_TTL_MS;
  const open = new Map<string, { email: string; at: number }>();
  const keyOf = (token: string) => createHash("sha256").update(token).digest("hex");
  const prune = () => {
    for (const [key, entry] of open) if (now() - entry.at >= ttlMs) open.delete(key);
  };
  return {
    give(email: string): string {
      prune();
      while (open.size >= max) open.delete(open.keys().next().value as string);
      const token = randomBytes(32).toString("base64url");
      open.set(keyOf(token), { email: normalizeAccountEmail(email), at: now() });
      return token;
    },
    matches(token: string | undefined, email: string): boolean {
      if (!token) return false;
      prune();
      const normalized = normalizeAccountEmail(email);
      const entry = open.get(keyOf(token));
      return normalized !== "" && entry?.email === normalized;
    },
    end(token: string | undefined): void {
      if (token) open.delete(keyOf(token));
    },
  };
}

export interface EmailSignInRouteDeps {
  cloudHome: boolean;
  emailSignIn: EmailSignIn;
  sessions: Pick<SessionRegistry, "attemptAllowed" | "noteFailure" | "clearFailures" | "issue">;
  people: Pick<PeopleLimit, "refuses" | "admit" | "wasRemoved">;
  cookieName: string;
  attempts: Pick<ReturnType<typeof createSignInAttempts>, "give" | "matches" | "end">;
  environment(): unknown;
  /** The host a sign-in code from here is for: never one a request merely claims on the open internet. */
  target(req: IncomingMessage): string | null;
}

/** An admin removed this address; the `@domain` entry no longer lets it in. The reply is the one for an address no list admits. */
const notAllowed = () => refusalBody(userError("serverError.email.notAllowed"));
const workspaceFull = () => ({ ...userError("serverError.email.workspaceFull"), code: "workspace_full" });

export async function emailSignInRoute(deps: EmailSignInRouteDeps, req: IncomingMessage, res: ServerResponse, path: string, method: string): Promise<boolean> {
  if (method !== "POST" || (path !== "/api/auth/email/start" && path !== "/api/auth/email/verify")) return false;
  // Never on a Cloud home: it is personal, and the owner's devices sign in through the Admin.
  if (deps.cloudHome) {
    json(res, 403, { ...userError("serverError.cloud.personal"), code: "cloud_personal" });
    return true;
  }
  if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) {
    json(res, 415, { error: "send the sign-in request as JSON (content-type: application/json)" });
    return true;
  }
  const { emailSignIn, sessions } = deps;
  if (!emailSignIn.enabled()) {
    json(res, 404, userError("serverError.email.notSetUp"));
    return true;
  }
  const source = requestSource(req);
  const allowed = sessions.attemptAllowed(source);
  if (!allowed.ok) {
    json(res, 429, userError("serverError.signIn.tooMany", { seconds: Math.ceil(allowed.retryAfterMs / 1000) }));
    return true;
  }
  const secureAttr = requestOrigin(req)?.startsWith("https://") === true ? "; Secure" : "";
  const body = await readBody(req);
  const email = typeof body?.email === "string" ? body.email : "";
  if (path === "/api/auth/email/start") {
    if (deps.people.wasRemoved(email)) {
      sessions.noteFailure(source);
      json(res, 403, notAllowed());
      return true;
    }
    if (deps.people.refuses(email)) {
      json(res, 403, workspaceFull());
      return true;
    }
    const started = await emailSignIn.start(email, deps.target(req), source, mailLanguage(req.headers["accept-language"]));
    if (!started.ok) {
      if (started.status === 403) sessions.noteFailure(source);
      json(res, started.status, refusalBody(started));
      return true;
    }
    const token = deps.attempts.give(email);
    res.setHeader("set-cookie", `${ATTEMPT_COOKIE}=${token}; Path=/api/auth/email; HttpOnly; SameSite=Strict; Max-Age=${SIGNIN_CODE_TTL_MS / 1000}${secureAttr}`);
    json(res, 200, { ok: true });
    return true;
  }
  const attemptToken = parseCookies(typeof req.headers.cookie === "string" ? req.headers.cookie : undefined).get(ATTEMPT_COOKIE);
  // Without the cookie from `start`, a code read from the mailbox alone signs nobody in.
  if (!deps.attempts.matches(attemptToken, email)) {
    json(res, 401, userError("serverError.email.otherWindow"));
    return true;
  }
  const code = typeof body?.code === "string" ? body.code : "";
  const label = typeof body?.label === "string" ? body.label : "";
  const verified = await emailSignIn.verify(email, code);
  if (!verified.ok) {
    if (verified.status === 401 || verified.status === 403 || verified.status === 429) sessions.noteFailure(source);
    console.warn(`email sign-in refused from ${source}: ${verified.error}`);
    json(res, verified.status, refusalBody(verified));
    return true;
  }
  if (deps.people.wasRemoved(verified.email)) {
    sessions.noteFailure(source);
    json(res, 403, notAllowed());
    return true;
  }
  if (deps.people.admit(verified.email) === "full") {
    json(res, 403, workspaceFull());
    return true;
  }
  sessions.clearFailures(source);
  const issued = sessions.issue({ label: label.trim() || labelFromUserAgent(req.headers["user-agent"]), scopes: verified.scopes, userId: verified.userId, email: verified.email });
  const secure = requestOrigin(req)?.startsWith("https://") === true;
  deps.attempts.end(attemptToken);
  res.setHeader("set-cookie", [
    ...sessionCookieHeaders(deps.cookieName, issued.token, { secure, maxAgeSeconds: cookieMaxAgeSeconds(issued.session) }),
    `${ATTEMPT_COOKIE}=; Path=/api/auth/email; HttpOnly; SameSite=Strict; Max-Age=0${secureAttr}`,
  ]);
  json(res, 200, { session: issued.session, environment: deps.environment() });
  return true;
}
