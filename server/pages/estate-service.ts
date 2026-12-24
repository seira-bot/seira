/**
 * The wire contract between a self-hosted server and the service that hosts Estates.
 *
 * The server makes every credential itself (`seira_ec_` and 32 random bytes, base64url) and presents it as a bearer.
 * No answer ever holds a credential, so an answer that is lost, logged or cached gives nothing away. The service keeps
 * only the SHA-256 of a credential.
 *
 * All calls are under `/v1/estate-connection` and answer JSON of at most 16 KB, never a redirect:
 *
 * - `POST /` with a new credential asks for a connection. 201 `{ userCode, verificationUrl, expiresIn, interval }`:
 *   an 8-character single-use code, the page where a signed-in person types it, and seconds. The page is on the
 *   service's own origin, and its address has no query, no fragment and never the code.
 * - `GET /` polls with that credential. 200 `{ status }`: `pending`, `slow_down` (add 5 seconds to the interval),
 *   `denied`, `expired`, or `approved`, which repeats on each later poll.
 * - `POST /refresh` with the current credential and `{ nextSha256 }` (hex) replaces it. 200 `{ status: "refreshed" }`. The same
 *   call again answers that too while that replacement is the current credential, so a lost answer can be asked for again. Any other
 *   use of a replaced credential ends the connection.
 * - `DELETE /` ends the connection or the open request. 200 `{ status: "ended" }`.
 * - `POST /grant` with the current credential and `{ action, pageId?, access? }` answers an upload grant for the connected
 *   account, as the desktop's token route does. A page it creates starts open to its owner only (`invited`, nobody
 *   invited), and the connection may update or delete only the pages it created; any other page answers 404.
 * - `POST /access` with `{ pageId, action: "get" | "set", access?: "invited" }`, for a page the connection created,
 *   answers `{ pageId, url, access, shareUrl }`: the access label and the service's page where the signed-in owner
 *   shares it. A server never reads who was invited, and can only make a page private.
 *
 * Any other 2xx body is no answer: the server asks again later.
 * 401 `{ error }` is final: `reused` when a replaced credential came back, else `ended`. The service also ends a
 * connection 30 days after its last refresh and 180 days after its approval.
 */
import { createHash, randomBytes } from "node:crypto";
import { z } from "zod";

const TIMEOUT_MS = 15_000;
/** Where a connection asks for upload grants: the pages client sends its request there, with the credential. */
export const ESTATE_GRANT_PATH = "/v1/estate-connection/grant";
/** Where a connection reads who can open one of its pages now. */
export const ESTATE_ACCESS_PATH = "/v1/estate-connection/access";
const ANSWER_MAX_BYTES = 16 * 1024;
const CODE_MAX_SECONDS = 10 * 60;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

export type EstatePoll = "pending" | "slow_down" | "denied" | "expired" | "approved" | "ended" | "unreachable";
export type EstateRefresh = "refreshed" | "reused" | "ended" | "unreachable";
export interface EstateCode { userCode: string; verificationUrl: string; expiresInMs: number; intervalMs: number }

export const newEstateCredential = (): string => `seira_ec_${randomBytes(32).toString("base64url")}`;
export const ESTATE_CREDENTIAL = /^seira_ec_[A-Za-z0-9_-]{43}$/;

/** Security: a credential and the page where a person approves it use https, or a loopback stand-in in tests. */
function safeUrl(value: string): URL | null {
  try {
    const url = new URL(value);
    const secure = url.protocol === "https:" || (url.protocol === "http:" && LOOPBACK.has(url.hostname));
    return secure && !url.username && !url.password && !url.search && !url.hash ? url : null;
  } catch {
    return null;
  }
}

/** The service that hosts Estates for Seira accounts. */
export const ESTATE_SERVICE_DEFAULT = "https://cloud.seira.bot";

/** Security: the operator's environment, else the built-in service, is the only source of this address; no request,
 * setting or answer changes it. `off` turns connecting off. */
export function estateServiceOrigin(env: NodeJS.ProcessEnv): string | null {
  const value = env.SEIRA_ESTATES_SERVICE_URL?.trim() || ESTATE_SERVICE_DEFAULT;
  if (value.toLowerCase() === "off") return null;
  const url = safeUrl(value);
  return url && url.pathname === "/" ? url.origin : null;
}

/** The address of the page where a person types the code, or null when it is elsewhere or would hand them the code. */
function codePage(value: string, origin: string, userCode: string): string | null {
  const url = safeUrl(value);
  if (!url || url.origin !== origin) return null;
  const bare = (text: string) => text.replace(/[^a-z0-9]/gi, "").toUpperCase();
  try {
    return bare(decodeURIComponent(url.href)).includes(bare(userCode)) ? null : url.href;
  } catch {
    return null;
  }
}

const codeSchema = z.object({
  userCode: z.string().regex(/^[A-Z0-9]{4}-?[A-Z0-9]{4}$/),
  verificationUrl: z.string().max(500),
  expiresIn: z.number().positive(),
  interval: z.number().positive(),
});
const pollSchema = z.object({ status: z.enum(["pending", "slow_down", "denied", "expired", "approved"]) });
const refreshedSchema = z.object({ status: z.literal("refreshed") });
const revokedSchema = z.object({ status: z.literal("ended") });
const finalSchema = z.object({ error: z.enum(["reused", "ended"]) });

async function boundedJson(response: Response): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body ?? []) {
    size += chunk.byteLength;
    if (size > ANSWER_MAX_BYTES) throw new Error("answer too large");
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

export function createEstateService(origin: string, http: typeof fetch = fetch) {
  /** Null when there is no answer to trust: no connection, a redirect, a timeout, or a body that is too large or not JSON. */
  const call = async (method: string, path: string, credential: string, options: { body?: object; signal?: AbortSignal } = {}) => {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    try {
      const response = await http(`${origin}/v1/estate-connection${path}`, {
        method, redirect: "error", cache: "no-store",
        signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
        headers: { authorization: `Bearer ${credential}`, accept: "application/json", ...(options.body ? { "content-type": "application/json" } : {}) },
        ...(options.body ? { body: JSON.stringify(options.body) } : {}),
      });
      const body = await boundedJson(response);
      const final = response.status === 401 ? finalSchema.safeParse(body) : null;
      return { ok: response.ok, body, final: final?.success ? final.data.error : null };
    } catch {
      return null;
    }
  };

  return {
    origin,
    async start(credential: string, signal: AbortSignal): Promise<EstateCode | null> {
      const answer = await call("POST", "", credential, { signal });
      const code = answer?.ok ? codeSchema.safeParse(answer.body) : null;
      const verificationUrl = code?.success ? codePage(code.data.verificationUrl, origin, code.data.userCode) : null;
      if (!code?.success || !verificationUrl) return null;
      return {
        userCode: code.data.userCode, verificationUrl,
        expiresInMs: Math.min(code.data.expiresIn, CODE_MAX_SECONDS) * 1000,
        intervalMs: Math.min(Math.max(code.data.interval, 1), 60) * 1000,
      };
    },
    async poll(credential: string, signal: AbortSignal): Promise<EstatePoll> {
      const answer = await call("GET", "", credential, { signal });
      if (answer?.final) return "ended";
      const poll = answer?.ok ? pollSchema.safeParse(answer.body) : null;
      return poll?.success ? poll.data.status : "unreachable";
    },
    async refresh(credential: string, next: string, signal: AbortSignal): Promise<EstateRefresh> {
      const answer = await call("POST", "/refresh", credential, { signal, body: { nextSha256: createHash("sha256").update(next).digest("hex") } });
      return answer?.final ?? (answer?.ok && refreshedSchema.safeParse(answer.body).success ? "refreshed" : "unreachable");
    },
    /** True once the service has said that the connection is over. */
    async revoke(credential: string): Promise<boolean> {
      const answer = await call("DELETE", "", credential);
      return answer !== null && (answer.final !== null || (answer.ok && revokedSchema.safeParse(answer.body).success));
    },
  };
}
export type EstateService = ReturnType<typeof createEstateService>;
