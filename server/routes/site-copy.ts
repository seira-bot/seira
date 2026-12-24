// POST /api/browser-sites/copy/ticket {profile | bot, sites} answers a single-use ticket and a new public key.
// POST /api/browser-sites/copy {profile | bot, ticket, encapsulatedKey, ciphertext} takes {cookies} sealed to that key
// (shared/site-copy-envelope.ts) and copies them into the bot browser.
// Security: only the one owner's admin session, over HTTPS. This server cannot see the certificate, so the sender checks
// it. The seal does not stop a proxy that ends TLS in front of this server: such a proxy could answer with its own key.
import type { IncomingMessage } from "node:http";

import { SITE_COPY_MAX_BYTES, siteCopyTargetName } from "../../shared/site-copy-envelope.ts";
import type { BrowserSitesTarget, ImportCookie, SignedInSites } from "../browser-sites.ts";
import { ChromeImportError } from "../browser/chrome-import/errors.ts";
import { checkSiteCopy, type SiteCopyRefusal } from "../browser/site-copy-rules.ts";
import { createSiteCopyTransfers, openSiteCopy, type SiteCopyTransfers } from "../browser/site-copy-transfer.ts";
import { isLoopbackHost, requestOrigin, type RequestAuth } from "../request-auth.ts";
import { browserSitesRef, type BrowserSitesRouteDeps } from "./browser-sites.ts";
import { fromPairedDevice } from "./paired-device.ts";
import { PASS, type RouteHandler } from "./table.ts";

export interface SiteCopyRouteDeps {
  target: BrowserSitesRouteDeps["target"];
  /** An admin session of the one person this server belongs to; false on a Cloud home and on a shared server. */
  owner(auth: RequestAuth): boolean;
  write(target: BrowserSitesTarget, cookies: ImportCookie[]): Promise<SignedInSites>;
  transfers?: SiteCopyTransfers;
}

const TICKET_BODY_BYTES = 16_384;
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
const EXPIRED = "This copy has expired or was already used. Start it again.";
const CHANGED = "This copy was started for another browser. Start it again.";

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

export function createSiteCopyRoutes(deps: SiteCopyRouteDeps): RouteHandler {
  const transfers = deps.transfers ?? createSiteCopyTransfers();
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
    if (!which) return json(res, 400, { error: "Name one browser profile or one bot." });

    if (asking) {
      const named = checkSiteCopy({ sites: body.sites, cookies: [] }, Date.now() / 1000);
      if (!named.ok) return json(res, REFUSED[named.reason].status, { error: REFUSED[named.reason].error });
      const target = await deps.target(which, null);
      if ("error" in target) return json(res, target.status, { error: target.error });
      const issued = await transfers.issue({ session, target: which, origin, sites: named.sites, browserSession: target.session });
      // The sender binds its own address, target and sites, not an echo of them. Only the session's id is news to it.
      return json(res, 200, { ...issued, session });
    }

    // Taken before anything is opened, so a second try with the same ticket fails whatever the first one did.
    const transfer = typeof body.ticket === "string" ? transfers.take(body.ticket, session) : null;
    if (!transfer) return json(res, 409, { error: EXPIRED });
    if (siteCopyTargetName(which) !== siteCopyTargetName(transfer.target) || origin !== transfer.origin) return json(res, 409, { error: CHANGED });
    const opened = await openSiteCopy(transfer, body.encapsulatedKey, body.ciphertext);
    if (!opened || typeof opened !== "object") return json(res, 400, { error: "Seira could not open these sign-ins. Start the copy again." });
    const copy = checkSiteCopy({ sites: transfer.sites, cookies: (opened as { cookies?: unknown }).cookies }, Date.now() / 1000);
    if (!copy.ok) return json(res, REFUSED[copy.reason].status, { error: REFUSED[copy.reason].error });
    const target = await deps.target(transfer.target, null);
    if ("error" in target) return json(res, target.status, { error: target.error });
    if (target.session !== transfer.browserSession) return json(res, 409, { error: CHANGED });
    try {
      const { running, sites } = await deps.write(target, copy.cookies);
      return json(res, 200, { imported: { sites: copiedSites(copy.sites, copy.cookies), cookies: copy.cookies.length }, skipped: copy.expired, running, sites });
    } catch (error) {
      // Security: only an error with words of our own passes. Any other may carry what the browser was sent.
      if (error instanceof ChromeImportError) return json(res, error.status, { error: error.message });
      return json(res, 503, { error: "Seira could not copy these sign-ins. Try again." });
    }
  };
}
