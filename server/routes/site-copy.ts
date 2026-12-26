// POST /api/browser-sites/copy/ticket {profile | bot, sites, seen} answers a single-use ticket and a new public key. `seen`
// is what the person agreed to. Right before the write it is compared with this server's own state, and the session must
// still be signed in as the only owner.
// POST /api/browser-sites/copy {profile | bot, ticket, encapsulatedKey, ciphertext} takes {cookies} sealed to that key
// (shared/site-copy-envelope.ts) and copies them into the bot browser. The same ticket again gets the same answer until its
// five minutes end, and {profile | bot, ticket, ask: "result"} asks for that answer: it ends a ticket that was not used.
// Security: only the one owner's admin session, over HTTPS. This server cannot see the certificate, so the sender checks
// it. The seal does not stop a proxy that ends TLS in front of this server: such a proxy could answer with its own key.
import type { IncomingMessage } from "node:http";

import { SITE_COPY_MAX_BYTES, siteCopyTargetName, type SiteCopyChange, type SiteCopySeen } from "../../shared/site-copy-envelope.ts";
import type { ImportCookie, SignedInSites } from "../browser-sites.ts";
import { ChromeImportError } from "../browser/chrome-import/errors.ts";
import type { BrowserEngineKind } from "../browser/config.ts";
import { checkSiteCopy, type SiteCopyRefusal } from "../browser/site-copy-rules.ts";
import { createSiteCopyTransfers, openSiteCopy, type SiteCopyAnswer, type SiteCopyTransfer, type SiteCopyTransfers } from "../browser/site-copy-transfer.ts";
import { isLoopbackHost, requestOrigin, type RequestAuth } from "../request-auth.ts";
import { browserSitesRef, engineOf, type BrowserSitesRef, type BrowserSitesRouteDeps, type SitesTarget } from "./browser-sites.ts";
import { fromPairedDevice } from "./paired-device.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface SiteCopyRouteDeps {
  target: BrowserSitesRouteDeps["target"];
  /** An admin session of the one person this server belongs to; false on a Cloud home and on a shared server. */
  owner(auth: RequestAuth): boolean;
  /** Whether this session is still signed in, by its id. */
  live(session: string): boolean;
  /** The browser's session, its engine and every bot that uses it now, null when it takes no copy any more. */
  users(which: BrowserSitesRef): { session: string; engine: BrowserEngineKind; bots: readonly string[] } | null;
  /** Every bot runs in the bot box now. */
  boxed(): boolean;
  /** Calls `beforeWrite` in the same tick as the write. A throw of it passes through, and nothing is written. */
  write(target: SitesTarget, cookies: ImportCookie[], beforeWrite: () => void): Promise<SignedInSites>;
  transfers?: SiteCopyTransfers;
}

/** 50 sites and SEEN_BOTS ids, each as long as it may be. */
const TICKET_BODY_BYTES = 65_536;
/** MAX_BOTS in electron/site-copy-server.mjs: the most that a consent screen names. */
const SEEN_BOTS = 200;
const BOT_ID = /^[\w.-]{1,128}$/u;
/** The sealed text in base64url, and room for the fields beside it. */
const COPY_BODY_BYTES = Math.ceil(((SITE_COPY_MAX_BYTES + 16) * 4) / 3) + 4_096;

// Fixed words: an answer never repeats a cookie's name, value, host or path.
const REFUSED: Record<SiteCopyRefusal, { status: number; error: string }> = {
  shape: { status: 400, error: "These sign-ins are not in a form that Seira accepts." },
  tooMany: { status: 413, error: "These are too many sign-ins for one copy. Choose fewer sites." },
  tooLarge: { status: 413, error: "These sign-ins are too large for one copy. Choose fewer sites." },
  badSite: { status: 400, error: "Choose sites from the list." },
  sensitive: { status: 400, error: "Seira does not copy sign-ins of identity, email or financial sites." },
  otherSite: { status: 400, error: "These sign-ins include a site that you did not choose." },
};
const refused = (status: number, error: string): SiteCopyAnswer => ({ status, body: { error } });
const changedAnswer = (changed: SiteCopyChange[]): SiteCopyAnswer =>
  ({ status: 409, body: { error: "This changed after you agreed, so nothing was copied. Start the copy again.", code: "copy_changed", changed } });
const EXPIRED: SiteCopyAnswer = { status: 409, body: { error: "This copy has expired. Nothing was copied. Start it again.", code: "copy_expired" } };
const NOT_RECEIVED: SiteCopyAnswer = { status: 409, body: { error: "The sign-ins of this copy never arrived. Nothing was copied. Start it again.", code: "copy_not_received" } };
const NOT_OWNER = refused(403, "You are not signed in as this server's only owner any more, so nothing was copied.");
const UNKNOWN = refused(409, "This server does not know this copy. Look at the bot's Signed-in sites before you start it again.");
const FAILED = refused(503, "Seira could not copy these sign-ins. Try again.");

/** The address the caller reached, when that is HTTPS and not this computer itself. */
function httpsOrigin(req: IncomingMessage): string | null {
  try {
    const { origin, protocol, host } = new URL(requestOrigin(req) ?? "");
    return protocol === "https:" && !isLoopbackHost(host) ? origin : null;
  } catch {
    return null;
  }
}

/** The owner's own session at a computer. A phone, a script's token and a sign-in made for a move are not. */
const ownSession = (req: IncomingMessage, auth: RequestAuth): string | null =>
  auth.kind === "session" && auth.scopes.includes("admin") && !auth.session.token && !auth.session.moveIn && !auth.session.moveOut && !fromPairedDevice(req, auth)
    ? auth.session.id : null;

const copiedSites = (sites: readonly string[], cookies: readonly ImportCookie[]) =>
  sites.filter((site) => cookies.some(({ domain }) => domain === site || domain.endsWith(`.${site}`))).length;

function readSeen(value: unknown): SiteCopySeen | null {
  const { bots, boxed } = (value ?? {}) as { bots?: unknown; boxed?: unknown };
  if (typeof boxed !== "boolean" || !Array.isArray(bots) || bots.length > SEEN_BOTS) return null;
  return bots.every((id) => typeof id === "string" && BOT_ID.test(id)) ? { bots, boxed } : null;
}

/** Thrown right before a write that may not happen any more. */
class SiteCopyStopped extends Error {
  readonly answer: SiteCopyAnswer;
  constructor(answer: SiteCopyAnswer) {
    super("The copy was stopped before its write.");
    this.answer = answer;
  }
}

export function createSiteCopyRoutes(deps: SiteCopyRouteDeps): RouteHandler {
  const transfers = deps.transfers ?? createSiteCopyTransfers();

  /** What a copy would reach that the person did not agree to. Fewer bots and a stronger box are no reason to stop. */
  function changes({ target, browserSession, engine, seen }: Pick<SiteCopyTransfer, "target" | "browserSession" | "engine" | "seen">): SiteCopyChange[] {
    const now = deps.users(target);
    if (now?.session !== browserSession || now.engine !== engine) return ["bot"];
    return [...(now.bots.some((id) => !seen.bots.includes(id)) ? ["bots" as const] : []), ...(seen.boxed && !deps.boxed() ? ["box" as const] : [])];
  }

  async function receive(transfer: SiteCopyTransfer, which: BrowserSitesRef, origin: string, auth: RequestAuth, body: Record<string, unknown>): Promise<SiteCopyAnswer> {
    if (body.ask === "result") return NOT_RECEIVED;
    if (siteCopyTargetName(which) !== siteCopyTargetName(transfer.target)) return changedAnswer(["bot"]);
    if (origin !== transfer.origin) return changedAnswer(["server"]);
    const opened = await openSiteCopy(transfer, body.encapsulatedKey, body.ciphertext);
    if (!opened || typeof opened !== "object") return refused(400, "Seira could not open these sign-ins. Start the copy again.");
    const copy = checkSiteCopy({ sites: transfer.sites, cookies: (opened as { cookies?: unknown }).cookies }, Date.now() / 1000);
    if (!copy.ok) return refused(REFUSED[copy.reason].status, REFUSED[copy.reason].error);
    const target = await deps.target(transfer.target, null);
    // The app asks the server again and names the reason, such as the new browser.
    if ("error" in target || target.session !== transfer.browserSession || engineOf(target) !== transfer.engine) return changedAnswer(["bot"]);
    try {
      await deps.write(target, copy.cookies, () => {
        if (!deps.live(transfer.session) || !deps.owner(auth)) throw new SiteCopyStopped(NOT_OWNER);
        const changed = changes(transfer);
        if (changed.length) throw new SiteCopyStopped(changedAnswer(changed));
      });
      return { status: 200, body: { imported: { sites: copiedSites(copy.sites, copy.cookies), cookies: copy.cookies.length }, skipped: copy.expired } };
    } catch (error) {
      if (error instanceof SiteCopyStopped) return error.answer;
      // Security: only an error with words of our own passes. Any other may carry what the browser was sent.
      return error instanceof ChromeImportError ? refused(error.status, error.message) : FAILED;
    }
  }

  return async ({ req, res, path, method, auth, json, readBody }) => {
    const asking = path === "/api/browser-sites/copy/ticket";
    if ((!asking && path !== "/api/browser-sites/copy") || method !== "POST") return PASS;
    res.setHeader("cache-control", "no-store");
    const session = ownSession(req, auth);
    if (!session || !deps.owner(auth)) return json(res, 403, { error: "Only this server's owner can copy sign-ins to it, from the Seira app on their computer." });
    const origin = httpsOrigin(req);
    if (!origin) return json(res, 403, { error: "Seira copies sign-ins only over HTTPS. Connect to this server by its https:// address." });
    const mediaType = String(req.headers["content-type"] ?? "").split(";", 1)[0]!.trim().toLowerCase();
    if (mediaType !== "application/json") return json(res, 415, { error: "content-type must be application/json" });

    const body = await readBody(req, asking ? TICKET_BODY_BYTES : COPY_BODY_BYTES);
    const which = body && typeof body === "object" ? browserSitesRef(body) : null;
    // Both tell the app, before it reads anything on the person's computer, what this server does: `comparesSeen` that it
    // compares, `copiesToNewBrowser` that it takes a copy also while the bots use Seira's own Chrome driver.
    if (!which) return json(res, 400, { error: "Name one browser profile or one bot.", ...(asking ? { comparesSeen: true, copiesToNewBrowser: true } : {}) });
    const send = (answer: SiteCopyAnswer) => json(res, answer.status, answer.body);

    if (asking) {
      const named = checkSiteCopy({ sites: body.sites, cookies: [] }, Date.now() / 1000);
      if (!named.ok) return send(refused(REFUSED[named.reason].status, REFUSED[named.reason].error));
      // Security: without the list nothing says which bots the person agreed to, so there is no copy.
      const seen = readSeen(body.seen);
      if (!seen) return send(refused(400, "This app does not say which bots you agreed to. Update the Seira app on your computer, then start the copy again."));
      const target = await deps.target(which, null);
      if ("error" in target) return send(refused(target.status, target.error));
      const transfer = { session, target: which, origin, sites: named.sites, browserSession: target.session, engine: engineOf(target), seen };
      // Compared here too, so that the person's computer does not ask for a password for a copy that can't go through.
      const changed = changes(transfer);
      if (changed.length) return send(changedAnswer(changed));
      const issued = await transfers.issue(transfer);
      // The sender binds its own address, target and sites, not an echo of them. Only the session's id is news to it.
      return json(res, 200, { ...issued, session, comparesSeen: true });
    }

    const claim = typeof body.ticket === "string" ? transfers.take(body.ticket, session) : { state: "unknown" as const };
    if (claim.state === "unknown") return send(UNKNOWN);
    if (claim.state === "expired") return send(EXPIRED);
    // Chromium can send one request twice, the second while the first still runs. Both get the one answer.
    if (claim.state === "used") return send(await claim.answer);
    const answer = await receive(claim.transfer, which, origin, auth, body).catch(() => FAILED);
    claim.end(answer);
    return send(answer);
  };
}
