// A signed-in person's own passkeys: list, add, remove. Adding needs a browser session that email opened in the last 15 minutes.
import { PASS, type RouteContext, type RouteHandler } from "./table.ts";
import type { Passkey, PasskeyStore } from "../passkeys.ts";
import { MAX_PASSKEYS_PER_PERSON } from "../passkeys.ts";
import { labelFromUserAgent, parseCookies } from "../request-auth.ts";
import { allowedScopes, type SignInAllowList } from "../account-signin.ts";
import type { PeopleLimit } from "../people-limit.ts";
import type { SessionRegistry } from "../sessions.ts";
import { withLogCode } from "../log-code.ts";
import { userError } from "../user-errors.ts";
import { ALG_EDDSA, ALG_ES256, ALG_RS256, trustedRp, verifyRegistration } from "../webauthn.ts";
import { ADD_WINDOW_MS, type PasskeyEnrollment } from "../passkey-enrollment.ts";
import { ADD_COOKIE, attemptCookie, CHALLENGE_TTL_MS, requestOriginHeader, tooManyChallenges, type PasskeyChallenges } from "./passkey-sign-in.ts";

export { ADD_WINDOW_MS };
const NAME_MAX = 64;
const ONE = /^\/api\/auth\/passkeys\/([\w-]{1,1400})$/;

export interface PasskeyRouteDeps {
  /** The server is not a Cloud home, Team Cloud or hosted workspace, and passkeys are offered. */
  offered(): boolean;
  origins(): string[];
  store: PasskeyStore;
  challenges: Pick<PasskeyChallenges, "give" | "take">;
  enrollment: Pick<PasskeyEnrollment, "has">;
  sessions: Pick<SessionRegistry, "revokePasskeys" | "isLive">;
  people: Pick<PeopleLimit, "wasRemoved">;
  lists(): SignInAllowList;
  serverName(): string;
  now?: () => number;
}

const view = (passkey: Passkey) => ({ id: passkey.id, name: passkey.name, host: passkey.rpId, createdAt: passkey.createdAt, lastUsedAt: passkey.lastUsedAt, synced: passkey.backedUp });

export function createPasskeyRoutes(deps: PasskeyRouteDeps): RouteHandler {
  const now = deps.now ?? Date.now;
  return async (ctx: RouteContext) => {
    const { req, res, path, method, auth, json, readBody } = ctx;
    const one = method === "DELETE" ? ONE.exec(path) : null;
    const own = (method === "GET" && path === "/api/auth/passkeys")
      || (method === "POST" && (path === "/api/auth/passkeys" || path === "/api/auth/passkeys/options")) || one;
    if (!own) return PASS;
    if (!deps.offered()) return json(res, 404, userError("serverError.passkey.notHere"));
    const session = auth.kind === "session" ? auth.session : null;
    const email = session?.email ?? "";
    const fresh = session !== null && !session.passkeyId && email !== "" && now() - session.createdAt < ADD_WINDOW_MS && auth.kind === "session" && auth.via === "cookie" && deps.enrollment.has(session.id, { email, userId: session.userId });
    const rp = trustedRp(requestOriginHeader(req), deps.origins());

    if (method === "GET") {
      if (!session || !email) return json(res, 200, { passkeys: [], canAdd: false, reason: "signInAgain" });
      const passkeys = deps.store.list(email).map(view);
      const reason = !fresh ? "signInAgain" : !rp ? "notHere" : passkeys.length >= MAX_PASSKEYS_PER_PERSON ? "limit" : undefined;
      return json(res, 200, { passkeys, canAdd: reason === undefined, ...(reason ? { reason } : {}) });
    }

    if (one) {
      if (!session || !email) return json(res, 403, userError("serverError.passkey.signInAgain"));
      const id = one[1]!;
      if (!deps.store.remove(email, id)) return json(res, 404, userError("serverError.passkey.notFound"));
      try {
        deps.sessions.revokePasskeys((passkeyId) => passkeyId === id);
      } catch {
        console.error("passkey removed, but the end of its sessions could not be saved; they stay ended until the next start");
      }
      return json(res, 200, { removed: true });
    }

    if (!session || !fresh) return json(res, 403, userError("serverError.passkey.signInAgain"));
    if (path === "/api/auth/passkeys/options") {
      if (deps.store.count(email) >= MAX_PASSKEYS_PER_PERSON) return json(res, 409, userError("serverError.passkey.limit"));
      if (!rp) return json(res, 404, userError("serverError.passkey.notHere"));
      const handle = deps.store.handleFor(email);
      if (!handle) return json(res, 403, userError("serverError.passkey.signInAgain"));
      const replaces = parseCookies(typeof req.headers.cookie === "string" ? req.headers.cookie : undefined).get(ADD_COOKIE);
      const given = deps.challenges.give({ kind: "add", email, sessionId: session.id, origin: rp.origin, rpId: rp.rpId, source: `session:${session.id}`, ...(replaces ? { replaces } : {}) });
      if (!given) return json(res, 429, tooManyChallenges());
      const { token, challenge } = given;
      res.setHeader("set-cookie", attemptCookie(ADD_COOKIE, token, "/api/auth/passkeys"));
      return json(res, 200, {
        options: {
          challenge,
          rp: { id: rp.rpId, name: deps.serverName() },
          user: { id: handle, name: email, displayName: email },
          pubKeyCredParams: [ALG_ES256, ALG_EDDSA, ALG_RS256].map((alg) => ({ type: "public-key", alg })),
          timeout: CHALLENGE_TTL_MS,
          attestation: "none",
          authenticatorSelection: { residentKey: "required", requireResidentKey: true, userVerification: "required" },
          excludeCredentials: deps.store.allIds(email).map((id) => ({ type: "public-key", id })),
        },
      });
    }

    if (!rp) return json(res, 404, userError("serverError.passkey.notHere"));
    const body = await readBody(req, 65_536);
    const attempt = deps.challenges.take(parseCookies(typeof req.headers.cookie === "string" ? req.headers.cookie : undefined).get(ADD_COOKIE));
    const refuse = (reason: string) => {
      const refused = userError("serverError.passkey.failed");
      console.warn(withLogCode(refused.errorCode, `passkey not added: ${reason}`));
      return json(res, 400, refused);
    };
    res.setHeader("set-cookie", attemptCookie(ADD_COOKIE, "", "/api/auth/passkeys", 0));
    if (!attempt || attempt.kind !== "add") return refuse("no open challenge for this browser");
    if (attempt.sessionId !== session.id || attempt.email !== email) return refuse("challenge belongs to another session");
    if (attempt.origin !== rp.origin) return refuse("origin changed");
    const checked = verifyRegistration({ credential: body?.credential, expectedChallenge: attempt.challenge, origin: attempt.origin, rpId: attempt.rpId });
    if (!checked.ok) return refuse(checked.reason);
    const asked = typeof body?.name === "string" ? body.name.replace(/[\p{Cc}\p{Cf}]/gu, "").trim().slice(0, NAME_MAX).trim() : "";
    const passkey: Passkey = {
      id: checked.value.credentialId,
      publicKey: checked.value.publicKey,
      alg: checked.value.alg,
      rpId: attempt.rpId,
      signCount: checked.value.signCount,
      backupEligible: checked.value.backupEligible,
      backedUp: checked.value.backedUp,
      transports: checked.value.transports,
      name: asked || labelFromUserAgent(req.headers["user-agent"]),
      userId: session.userId ?? `email:${email}`,
      createdAt: now(),
      lastUsedAt: null,
      emailConfirmedAt: session.createdAt,
    };
    const stillFresh = now() - session.createdAt < ADD_WINDOW_MS && deps.enrollment.has(session.id, { email, userId: session.userId });
    if (!stillFresh || !deps.sessions.isLive(session.id) || !allowedScopes(email, deps.lists()) || deps.people.wasRemoved(email)) {
      return json(res, 403, userError("serverError.passkey.signInAgain"));
    }
    const added = deps.store.add(email, passkey);
    if (!added.ok) return added.reason === "limit" ? json(res, 409, userError("serverError.passkey.limit")) : refuse(`could not store: ${added.reason}`);
    return json(res, 201, { passkey: view(passkey) });
  };
}
