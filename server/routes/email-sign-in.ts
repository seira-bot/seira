import { createHash, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";

import { CODE_FORMAT, CODE_WRONG, codeShapeOk, type EmailSignIn } from "../account-signin.ts";
import { json, readBody } from "../harness/http.ts";
import type { PasskeyStore } from "../passkeys.ts";
import type { PasskeyEnrollment } from "../passkey-enrollment.ts";
import type { PeopleLimit } from "../people-limit.ts";
import { normalizeAccountEmail } from "../../electron/control-plane-client.mjs";
import { labelFromUserAgent, parseCookies, requestOrigin, requestSource, sessionCookieHeaders } from "../request-auth.ts";
import { cookieMaxAgeSeconds, type SessionRegistry } from "../sessions.ts";
import { SIGNIN_CODE_TTL_MS } from "../sign-in-mail.ts";
import { mailLanguage } from "../sign-in-mail-relay.ts";
import { loggedCode, withLogCode } from "../log-code.ts";
import { refusalBody, userError } from "../user-errors.ts";

const ATTEMPT_COOKIE = "seira_signin_attempt";

export function createSignInAttempts(options: { now?: () => number; max?: number; ttlMs?: number } = {}) {
  const now = options.now ?? (() => performance.now());
  const max = options.max ?? 1000;
  const ttlMs = options.ttlMs ?? SIGNIN_CODE_TTL_MS;
  const open = new Map<string, { email: string; at: number }>();
  const latest = new Map<string, string>();
  const queues = new Map<string, Promise<void>>();
  const keyOf = (token: string) => createHash("sha256").update(token).digest("hex");
  const drop = (key: string) => {
    const entry = open.get(key);
    if (!entry) return;
    open.delete(key);
    if (latest.get(entry.email) === key) latest.delete(entry.email);
  };
  const prune = () => {
    for (const [key, entry] of open) if (now() - entry.at >= ttlMs) drop(key);
  };
  return {
    /** Start and verify for one address run one at a time, so the bound attempt is always the one whose code was made last. */
    serial<T>(email: string, work: () => Promise<T>): Promise<T> {
      const key = normalizeAccountEmail(email);
      const run = (queues.get(key) ?? Promise.resolve()).then(work);
      const tail = run.then(() => {}, () => {});
      queues.set(key, tail);
      void tail.then(() => {
        if (queues.get(key) === tail) queues.delete(key);
      });
      return run;
    },
    forget(email: string): void {
      const key = latest.get(normalizeAccountEmail(email));
      if (key) drop(key);
    },
    give(email: string): string {
      prune();
      const normalized = normalizeAccountEmail(email);
      const previous = latest.get(normalized);
      if (previous) drop(previous);
      while (open.size >= max) drop(open.keys().next().value as string);
      const token = randomBytes(32).toString("base64url");
      const key = keyOf(token);
      open.set(key, { email: normalized, at: now() });
      latest.set(normalized, key);
      return token;
    },
    matches(token: string | undefined, email: string): boolean {
      if (!token) return false;
      prune();
      const normalized = normalizeAccountEmail(email);
      const key = keyOf(token);
      const entry = open.get(key);
      return normalized !== "" && entry?.email === normalized && latest.get(normalized) === key;
    },
    end(token: string | undefined): void {
      if (token) drop(keyOf(token));
    },
  };
}

export interface EmailSignInRouteDeps {
  cloudHome: boolean;
  emailSignIn: EmailSignIn;
  sessions: Pick<SessionRegistry, "attemptAllowed" | "noteFailure" | "clearFailures" | "issue" | "revokePasskeys">;
  people: Pick<PeopleLimit, "refuses" | "admit" | "wasRemoved">;
  cookieName: string;
  passkeys?: Pick<PasskeyStore, "confirmEmail">;
  enrollment?: Pick<PasskeyEnrollment, "give" | "endOthers">;
  attempts: Pick<ReturnType<typeof createSignInAttempts>, "give" | "matches" | "end" | "serial" | "forget">;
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
  // A phone app has no cookie jar: it gets the attempt in the body and the session as a bearer, under the same attempt rules.
  const app = body?.app === true;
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
    return deps.attempts.serial(email, async () => {
      const started = await emailSignIn.start(email, deps.target(req), source, mailLanguage(req.headers["accept-language"]));
      if (!started.ok) {
        if (started.status >= 500) deps.attempts.forget(email);
        if (started.status === 403) sessions.noteFailure(source);
        json(res, started.status, refusalBody(started));
        return true;
      }
      const token = deps.attempts.give(email);
      if (app) {
        json(res, 200, { ok: true, attempt: token });
        return true;
      }
      res.setHeader("set-cookie", `${ATTEMPT_COOKIE}=${token}; Path=/api/auth/email; HttpOnly; SameSite=Strict; Max-Age=${SIGNIN_CODE_TTL_MS / 1000}${secureAttr}`);
      json(res, 200, { ok: true });
      return true;
    });
  }
  const attemptToken = app
    ? (typeof body?.attempt === "string" ? body.attempt : undefined)
    : parseCookies(typeof req.headers.cookie === "string" ? req.headers.cookie : undefined).get(ATTEMPT_COOKIE);
  const code = typeof body?.code === "string" ? body.code : "";
  if (!codeShapeOk(code)) {
    json(res, CODE_FORMAT.status, refusalBody(CODE_FORMAT));
    return true;
  }
  return deps.attempts.serial(email, async () => {
    // A code read from the mailbox alone signs nobody in: only the browser or app of the latest start for this address may verify it.
    if (!deps.attempts.matches(attemptToken, email)) {
      sessions.noteFailure(source);
      console.warn(withLogCode(loggedCode(CODE_WRONG), `email sign-in refused from ${source}: attempt not bound to this ${app ? "app" : "browser"}`));
      json(res, CODE_WRONG.status, refusalBody(CODE_WRONG));
      return true;
    }
    const label = typeof body?.label === "string" ? body.label : "";
    const verified = await emailSignIn.verify(email, code);
    if (!verified.ok) {
      if (verified.status === 401 || verified.status === 403 || verified.status === 429) sessions.noteFailure(source);
      console.warn(withLogCode(loggedCode(verified), `email sign-in refused from ${source}: ${verified.error}`));
      json(res, verified.status, refusalBody(verified));
      return true;
    }
    deps.enrollment?.endOthers({ email: verified.email, userId: verified.userId });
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
    const confirmed = deps.passkeys?.confirmEmail(verified.email, Date.now(), verified.userId) ?? { removed: [], saved: true };
    let saved = confirmed.saved;
    try {
      if (confirmed.removed.length) deps.sessions.revokePasskeys((id) => confirmed.removed.includes(id));
    } catch {
      saved = false;
    }
    if (!saved) {
      const refused = userError("serverError.passkey.saveFailed");
      console.error(withLogCode(refused.errorCode, "email sign-in refused: the end of the old account's passkeys could not be saved"));
      json(res, 503, refused);
      return true;
    }
    const issued = sessions.issue({ label: label.trim() || labelFromUserAgent(req.headers["user-agent"]), scopes: verified.scopes, userId: verified.userId, email: verified.email });
    deps.attempts.end(attemptToken);
    if (app) {
      json(res, 200, { token: issued.token, session: issued.session, environment: deps.environment() });
      return true;
    }
    deps.enrollment?.give(issued.session.id, { email: verified.email, userId: verified.userId });
    const secure = requestOrigin(req)?.startsWith("https://") === true;
    res.setHeader("set-cookie", [
      ...sessionCookieHeaders(deps.cookieName, issued.token, { secure, maxAgeSeconds: cookieMaxAgeSeconds(issued.session) }),
      `${ATTEMPT_COOKIE}=; Path=/api/auth/email; HttpOnly; SameSite=Strict; Max-Age=0${secureAttr}`,
    ]);
    json(res, 200, { session: issued.session, environment: deps.environment() });
    return true;
  });
}
