import { ESTATE_ACCESS, readEstateAccess, type EstateAccess, type OwnEstateAudience } from "../../shared/estate-access.ts";
import type { PageFile } from "./bundle.ts";
import { PAGES_ACCESS_PATH, pagesAuthHeaders, type PagesAccess } from "./access.ts";
import { ESTATE_ACCESS_PATH } from "./estate-service.ts";

export interface PageUsage { pages: number; limit: number }
export type PagesFailure = {
  ok: false;
  /** sign_in: no Seira account here, or its sign-in ended. limit: the plan's pages are used up. gone: the page to update
   * or unpublish no longer exists (unpublished or taken down). refused: the page itself was refused (too big, a file type).
   * elsewhere: a page at a Seira link, on a server that has no way to take it down. */
  reason: "sign_in" | "limit" | "rate_limited" | "gone" | "refused" | "unavailable" | "elsewhere";
  message: string;
  usage?: PageUsage;
  upgrade?: boolean;
  plan?: string;
  /** The PUT may have committed even though its answer was lost. Keep this page removable. */
  uncertain?: { pageId: string; url: string };
};
/** A bot's tool call: `assertActive` throws once its turn has ended, and `signal` aborts once its turn ends or its request
 * is gone. Security: each token and each upload or delete is preceded by `assertActive`, and `signal` aborts the one in
 * flight. An upload the Worker may have stored keeps its id and a recovery card even after Stop. */
export interface PagesCall { assertActive?: () => void; signal?: AbortSignal }
/** `audience`: only a page this server serves itself. */
export type Published = { ok: true; pageId: string; url: string; usage: PageUsage; badge: boolean; access: EstateAccess; audience?: OwnEstateAudience };
export type Unpublished = { ok: true; pageId: string; usage: PageUsage | null };

interface Minted {
  token: string; pageId: string; uploadUrl: string; pageUrl: string; access: EstateAccess;
  limits: { pages: number; bytes: number; files: number; perHour: number };
  limit?: { message: string; upgrade: boolean };
  plan?: string;
}

export const SIGN_IN_MESSAGE = "Publishing a page needs a Seira account. Sign in to Seira in the app's Settings, then ask again.";
const UNAVAILABLE = "Publishing isn't available right now. Try again in a few minutes.";
const NOT_TURNED_ON = "Public links for pages aren't available on this account.";
const NARROWER_ONLY: Record<Exclude<EstateAccess, "link">, string> = { invited: "only invited people", team: "only your team" };
/** The service has no such access, or did not confirm it. */
const accessRefused = (access: EstateAccess | undefined) => access && access !== "link"
  ? `Sharing a page with ${NARROWER_ONLY[access]} isn't available on this account yet, so nothing was published. A published page can be opened by anyone with the link.`
  : "Seira's pages service gave this page a sharing setting that wasn't asked for or that this version doesn't know, so nothing was published. Update Seira, then try again.";
const ACCESS_UNCONFIRMED = "The page was uploaded, but who can open it couldn't be confirmed. Unpublish it to remove it.";
/** A server with no desktop app to sign in through and no Cloud home (`seira serve`): no Settings sign-in can help. */
export const SELF_HOSTED_MESSAGE = "This server publishes no pages yet. The person who runs it can turn that on: start it with `seira serve --tailscale --estates` or `seira serve --domain HOST --estates`.";
const NOT_PRIVATE = "The Estates service didn't confirm that the new page opens only for its owner, so nothing was published.";
const CONNECTION_ENDED = "This server's connection to Seira Estates has ended, so nothing was published. An admin can connect again in Settings → Overview → Estates.";
const ELSEWHERE_MESSAGE = "This server can't take down a page at a Seira link, so the page may still open. Take it down where it was published: in the Seira app or the Cloud you moved from.";
const TOKEN_TIMEOUT_MS = 15_000, UPLOAD_TIMEOUT_MS = 60_000;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

const fail = (reason: PagesFailure["reason"], message: string, extra: Partial<PagesFailure> = {}): PagesFailure => ({ ok: false, reason, message, ...extra });
const usageOf = (value: unknown): PageUsage | undefined => {
  const usage = value as { pages?: unknown; limit?: unknown } | null;
  return usage && Number.isInteger(usage.pages) && Number.isInteger(usage.limit) ? { pages: Number(usage.pages), limit: Number(usage.limit) } : undefined;
};
/** Security: an upload token goes only to an https Worker, or to a loopback stand-in in development and tests. */
const safeUrl = (value: unknown): URL | null => {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname)) ? url : null;
  } catch {
    return null;
  }
};
const readJson = async (response: Response): Promise<Record<string, unknown>> => {
  try {
    const body = await response.json();
    return body && typeof body === "object" && !Array.isArray(body) ? body as Record<string, unknown> : {};
  } catch {
    return {};
  }
};
const callSignal = (call: PagesCall, ms: number) => call.signal ? AbortSignal.any([call.signal, AbortSignal.timeout(ms)]) : AbortSignal.timeout(ms);
const said = (body: Record<string, unknown>, fallback: string) => typeof body.message === "string" && body.message.trim() ? body.message.trim().slice(0, 500) : fallback;

/** A self-hosted server's Estates connection, as the pages client uses it: where it asks for upload grants, and the
 * connection's `withCredential`, which lends the current credential for one request or answers null without one. */
export interface PagesConnection {
  url: string;
  withCredential<T>(work: (credential: string, signal: AbortSignal) => Promise<T>): Promise<T | null>;
}

export function createPagesClient(options: { access: () => PagesAccess | null; connection?: () => PagesConnection | null; notOffered?: () => boolean; selfHosted?: boolean; fetch?: typeof fetch; now?: () => number }) {
  const http = options.fetch ?? fetch, now = options.now ?? Date.now;

  const mint = async (action: "create" | "update" | "delete", call: PagesCall, pageId?: string, wanted?: EstateAccess): Promise<Minted | PagesFailure> => {
    const access = options.access();
    if (access) return mintWith(access, action, call, pageId, wanted);
    // Security: the credential is lent for the grant request only; the upload that follows uses the grant.
    const link = options.connection?.();
    if (link) {
      const minted = await link.withCredential((token, signal) => mintWith({ kind: "connection", url: link.url, token }, action, { ...call, signal: call.signal ? AbortSignal.any([call.signal, signal]) : signal }, pageId, wanted));
      return minted ?? fail("unavailable", CONNECTION_ENDED);
    }
    if (options.notOffered?.()) return fail("unavailable", NOT_TURNED_ON);
    if (options.selfHosted && action === "delete") return fail("elsewhere", ELSEWHERE_MESSAGE);
    return options.selfHosted ? fail("unavailable", SELF_HOSTED_MESSAGE) : fail("sign_in", SIGN_IN_MESSAGE);
  };

  /** Security: a page's files leave this server only once the service has confirmed the access that was asked for. One that
   * doesn't know `access` ignores it and names none, which reads as a public link, so a narrower request ends here. */
  const mintWith = async (access: PagesAccess, action: "create" | "update" | "delete", call: PagesCall, pageId?: string, wanted?: EstateAccess): Promise<Minted | PagesFailure> => {
    const body = JSON.stringify({ action, ...(pageId ? { pageId } : {}), ...(wanted ? { access: wanted } : {}) });
    let response: Response;
    call.assertActive?.();
    try {
      response = await http(access.url, { method: "POST", redirect: "error", signal: callSignal(call, TOKEN_TIMEOUT_MS), body,
        headers: { "content-type": "application/json", accept: "application/json", ...pagesAuthHeaders(access, body, now()) } });
    } catch {
      return fail("unavailable", UNAVAILABLE);
    }
    const answer = await readJson(response);
    if (response.status === 401) {
      return access.kind === "desktop" ? fail("sign_in", "Your Seira sign-in has ended. Sign in to Seira again in the app's Settings, then ask again.")
        : access.kind === "connection" ? fail("unavailable", CONNECTION_ENDED) : fail("sign_in", UNAVAILABLE);
    }
    // A page this server's connection did not publish: the desktop or another connection did.
    if (access.kind === "connection" && response.status === 404 && action !== "create") return fail("elsewhere", ELSEWHERE_MESSAGE);
    if (response.status === 402) {
      const usage = usageOf(answer.usage);
      return fail("limit", said(answer, "This account's pages are used up."), { ...(usage ? { usage } : {}), upgrade: answer.upgrade === true,
        ...(typeof answer.plan === "string" && /^[a-z][a-z0-9-]{0,23}$/.test(answer.plan) ? { plan: answer.plan } : {}) });
    }
    if (response.status === 429) return fail("rate_limited", said(answer, "You've published a lot this hour. Try again in a few minutes."));
    if (response.status === 400 && wanted && answer.error === "access_not_supported") return fail("refused", accessRefused(wanted));
    const uploadUrl = safeUrl(answer.uploadUrl)?.href.replace(/\/+$/, ""), pageUrl = safeUrl(answer.pageUrl)?.href;
    if (!response.ok || typeof answer.token !== "string" || typeof answer.pageId !== "string" || !uploadUrl || !pageUrl || !answer.limits) {
      return fail("unavailable", response.status === 404 || response.status === 501 ? NOT_TURNED_ON : UNAVAILABLE);
    }
    const granted = action === "delete" ? "link" : readEstateAccess(answer.access);
    if (!granted || (wanted && granted !== wanted)) return fail("refused", accessRefused(wanted));
    // Security: a page a self-hosted server creates over its connection starts open to its owner only.
    if (access.kind === "connection" && action === "create" && granted !== "invited") return fail("refused", NOT_PRIVATE);
    const limit = answer.limit as Minted["limit"];
    return { token: answer.token, pageId: answer.pageId, uploadUrl, pageUrl, access: granted, limits: answer.limits as Minted["limits"], ...(typeof answer.plan === "string" ? { plan: answer.plan } : {}),
      ...(limit && typeof limit.message === "string" ? { limit: { message: limit.message, upgrade: limit.upgrade === true } } : {}) };
  };

  const workerFailure = (status: number, body: Record<string, unknown>, minted: Minted): PagesFailure => {
    if (status === 402) {
      const usage = usageOf(body.usage);
      return fail("limit", minted.limit?.message ?? said(body, "This account's pages are used up."), { ...(usage ? { usage } : {}), upgrade: minted.limit?.upgrade ?? false,
        ...(minted.plan ? { plan: minted.plan } : {}) });
    }
    if (status === 404 || status === 410) return fail("gone", said(body, "That page no longer exists."));
    if (status === 429) return fail("rate_limited", said(body, "You've published a lot this hour. Try again in a few minutes."));
    if (status === 400 || status === 413 || status === 415) return fail("refused", said(body, "The pages service couldn't take this page."));
    return fail("unavailable", UNAVAILABLE);
  };

  return {
    /** A new page (no `pageId`), or new files at an existing page's same link. */
    async publish(input: { title: string; files: readonly PageFile[]; pageId?: string;
      /** Who may open it. Without one, a new page gets a link anyone can open and an existing page keeps what it has. */
      access?: EstateAccess;
      /** The page that is gone and that the new one takes the place of, so it doesn't count as one more. */
      replaces?: string;
      /** Persists the minted id before the PUT, so a lost answer cannot leave an unknown public page. */
      beforeUpload: (page: { pageId: string; url: string; audience?: OwnEstateAudience }) => void }, call: PagesCall = {}): Promise<Published | PagesFailure> {
      const minted = await mint(input.pageId ? "update" : "create", call, input.pageId, input.access);
      if ("ok" in minted) return minted;
      const bytes = input.files.reduce((sum, file) => sum + file.data.byteLength, 0);
      if (input.files.length > minted.limits.files) return fail("refused", `A page can have at most ${minted.limits.files} files.`);
      if (bytes > minted.limits.bytes) return fail("refused", `A page can be at most ${minted.limits.bytes} bytes.`);
      const form = new FormData();
      form.set("manifest", JSON.stringify({ title: input.title, files: input.files.map((file) => ({ path: file.path, size: file.data.byteLength })) }));
      input.files.forEach((file, index) => form.set(`f${index}`, new Blob([new Uint8Array(file.data)])));
      let response: Response;
      call.assertActive?.();
      const signal = callSignal(call, UPLOAD_TIMEOUT_MS);
      if (signal.aborted) return fail("unavailable", UNAVAILABLE);
      const page = { pageId: minted.pageId, url: minted.pageUrl };
      input.beforeUpload(page);
      const uncertain = () => fail("unavailable", UNAVAILABLE, { uncertain: page });
      try {
        response = await http(`${minted.uploadUrl}/v1/pages/${minted.pageId}`, { method: "PUT", redirect: "error", signal,
          headers: { authorization: `Bearer ${minted.token}`, accept: "application/json" }, body: form });
      } catch {
        return uncertain();
      }
      const body = await readJson(response);
      if (signal.aborted) return uncertain();
      if (!response.ok) {
        const failure = workerFailure(response.status, body, minted);
        return failure.reason === "unavailable" ? uncertain() : failure;
      }
      // Stored with another access than the one confirmed: the page stays listed, so it can be taken down.
      if (readEstateAccess(body.access) !== minted.access) return fail("unavailable", ACCESS_UNCONFIRMED, { uncertain: page });
      const usage = usageOf(body.usage);
      return { ok: true, pageId: minted.pageId, url: minted.pageUrl, usage: usage ?? { pages: 0, limit: minted.limits.pages }, badge: body.badge === true, access: minted.access };
    },
    /** Who can open a Seira link now, as the service says; null when it can't be asked or gave no clear answer. The owner
     * can change it on the service's own page, so what the last publish confirmed may be out of date. */
    async currentAccess(pageId: string, signal: AbortSignal): Promise<EstateAccess | null> {
      const ask = async (url: string, token: string, signal: AbortSignal): Promise<EstateAccess | null> => {
        try {
          const response = await http(url, { method: "POST", redirect: "error", signal, body: JSON.stringify({ pageId, action: "get" }),
            headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${token}` } });
          const body = await readJson(response);
          if (!response.ok || body.pageId !== pageId) return null;
          return ESTATE_ACCESS.find((access) => access === body.access) ?? null;
        } catch {
          return null;
        }
      };
      const access = options.access();
      if (access) return access.kind === "desktop" ? ask(`${new URL(access.url).origin}${PAGES_ACCESS_PATH}`, access.token, signal) : null;
      const link = options.connection?.();
      if (!link) return null;
      return link.withCredential((token, lent) => ask(`${new URL(link.url).origin}${ESTATE_ACCESS_PATH}`, token, AbortSignal.any([signal, lent])));
    },
    async unpublish(pageId: string, call: PagesCall = {}): Promise<Unpublished | PagesFailure> {
      const minted = await mint("delete", call, pageId);
      if ("ok" in minted) return minted;
      let response: Response;
      call.assertActive?.();
      try {
        response = await http(`${minted.uploadUrl}/v1/pages/${pageId}`, { method: "DELETE", redirect: "error", signal: callSignal(call, TOKEN_TIMEOUT_MS),
          headers: { authorization: `Bearer ${minted.token}`, accept: "application/json" } });
      } catch {
        return fail("unavailable", UNAVAILABLE);
      }
      const body = await readJson(response);
      if (!response.ok) return workerFailure(response.status, body, minted);
      return { ok: true, pageId, usage: usageOf(body.usage) ?? null };
    },
  };
}
export type PagesClient = ReturnType<typeof createPagesClient>;
