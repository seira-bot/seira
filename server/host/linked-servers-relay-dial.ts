// The joiner's side of a link through Seira Relay: a fetch whose requests travel as streams of one end-to-end encrypted
// session with the inviter.
//
// Security invariants:
// - Only the relay nodes the invite named are dialed, each by a name the relay host rule takes. At every connect the name
//   is resolved once, every answer must be public, and the socket connects to those answers. TLS is checked against the
//   node's name.
// - Every request goes out inside a session that proved it holds the private half of the key the invite pinned. A close
//   code or a failed handshake is an error of the request, never an answer: a relay can write any close code. Only what
//   the inviter says inside a session (`removed`) means that the link is over.
// - The credential in a request is always the one its session was opened with. After the link got a new credential or a
//   new relay route, requests stay on the open session until one opened with the new values is there, and what still
//   runs on the older session then ends there. A refusal of a replaced credential says nothing about the link.
import type { LookupAddress } from "node:dns";
import { request as httpRequest, type IncomingMessage } from "node:http";
import type { LookupFunction } from "node:net";
import { Readable, Transform, pipeline } from "node:stream";
import { WebSocket as WsSocket } from "ws";

import { credentialHash, keyId } from "../../companion/src/e2e/credentials.ts";
import { parseDescriptor, type E2EDescriptor } from "../../companion/src/e2e/descriptor.ts";
import { TRANSPORT_RELAY } from "../../companion/src/e2e/noise.ts";
import { dial } from "../../companion/src/e2e/phone.ts";
import type { E2ESession } from "../../companion/src/e2e/session.ts";
import { FILE_IDLE_MS } from "../bot-link/dial.ts";
import { linkAdmission, linkPsk, type LinkSecret } from "../bot-link/relay-keys.ts";
import { loopbackAllowed, resolveDialable, type DestinationDeps } from "./linked-servers-egress.ts";

/** RFC 6761 reserves `.invalid`: the address a relayed link keeps where an https link keeps its origin. */
export const RELAY_ORIGIN = "https://linked-server.invalid";
/** The largest message the relay passes on. */
const MAX_MESSAGE = 70_000;
const CONNECT_MS = 10_000;
/** The relay's close codes that ask for a wait, and the least wait after each. */
const RATE_LIMITED = 4429, BUSY = 4503;
const RATE_LIMITED_MS = 30_000, BUSY_MS = 5_000, WAIT_MAX_MS = 60_000;
/** The wait between two tries to replace a session that still works, and before a replaced one with nothing on it ends. */
const REPLACE_RETRY_MS = 2_000, RETIRE_MS = 1_000;

export type RelayDescriptor = Required<Pick<E2EDescriptor, "v" | "k" | "h" | "r">>;

/** The relay route an invite or a saved link names, or null when any part of it breaks the rules of the wire spec. */
export function relayDescriptor(value: unknown): RelayDescriptor | null {
  const parsed = typeof value === "object" ? parseDescriptor(value) : null;
  if (parsed?.outcome !== "ok" || !parsed.hostId) return null;
  const { k, h, r } = parsed.descriptor;
  return { v: 1, k, h: h!, r: r! };
}

export interface RelayRouteOptions extends DestinationDeps {
  descriptor: RelayDescriptor;
  kind: LinkSecret;
  /** The invite's code or the link's token, read at each connect. */
  secret(): string | undefined;
  /** The inviter said inside a session that it removed this link. */
  removed?(): void;
  /** Tests only: where a node is, in place of `wss://<node>`, and a certificate authority to trust for it. */
  baseUrl?(node: string): string;
  ca?: string;
  /** How long the body of an answer may stop coming before it is given up. */
  bodyIdleMs?: number;
}

/** The checked answers and nothing else, however often the socket asks. */
const pinned = (addresses: LookupAddress[]): LookupFunction => ((_host: string, options: { all?: boolean }, done: (error: null, address: string | LookupAddress[], family?: number) => void) => {
  if (options.all) done(null, addresses);
  else done(null, addresses[0]!.address, addresses[0]!.family);
}) as unknown as LookupFunction;

function retryAfter(code: number, reason: string): number {
  if (code === RATE_LIMITED) return RATE_LIMITED_MS;
  if (code !== BUSY) return 0;
  let asked = Number.NaN;
  try { asked = Number((JSON.parse(reason) as { retryInMs?: unknown } | null)?.retryInMs); } catch { /* the default stands */ }
  return asked > 0 ? Math.min(asked, WAIT_MAX_MS) : BUSY_MS;
}

export interface RelayRoute {
  fetch: typeof fetch;
  /** The other side is at this route now, with the same key: the next session goes there. */
  move(to: RelayDescriptor): void;
  close(): void;
}

/** One open session, what it was opened with, and how many of its requests still run. */
interface Held { session: E2ESession<never>; token: string; host: string; active: number; retired: boolean }

export function createRelayRoute({ descriptor: first, kind, secret, removed, baseUrl, ca, bodyIdleMs = FILE_IDLE_MS, ...destination }: RelayRouteOptions): RelayRoute {
  let descriptor = first, current: Held | null = null, opening: Promise<Held> | null = null;
  let closed = false, notBefore = 0, replaceAt = 0;
  const all = new Set<Held>();

  const endIdle = (one: Held) => { if (one.retired && one.active === 0) one.session.shutdown(); };
  function retire(one: Held): void {
    setTimeout(() => { one.retired = true; endIdle(one); }, RETIRE_MS).unref();
  }

  async function dialNode(node: string, at: RelayDescriptor, token: string, waits: (ms: number) => void): Promise<E2ESession<never>> {
    const url = new URL(`${baseUrl ? baseUrl(node) : `wss://${node}`}/v1/phone`);
    if (url.protocol !== "wss:" && !(destination.allowLoopback ?? loopbackAllowed())) throw new Error("the relay is reached over TLS only");
    const addresses = await resolveDialable(url.hostname, destination);
    const remoteStatic = Buffer.from(at.k, "base64url"), hostId = Buffer.from(at.h, "base64url"), hash = credentialHash(token);
    return dial({
      url: url.href, transportByte: TRANSPORT_RELAY, remoteStatic, psk: linkPsk(kind, hash, keyId(remoteStatic)), app: "seira-link/1",
      relay: { hostId, adm: linkAdmission(kind, hash, hostId) },
      connect: (address, protocols) => {
        const socket = new WsSocket(address, protocols, { lookup: pinned(addresses), rejectUnauthorized: true, followRedirects: false, perMessageDeflate: false, maxPayload: MAX_MESSAGE, handshakeTimeout: CONNECT_MS, ...(ca ? { ca } : {}) });
        socket.on("close", (code, reason) => { waits(retryAfter(code, reason.toString("utf8"))); });
        return socket as unknown as WebSocket;
      },
    });
  }

  async function open(): Promise<Held> {
    if (Date.now() < notBefore) throw new Error("the relay asked this server to wait");
    const token = secret(), at = descriptor;
    if (!token) throw new Error("not linked");
    let failure: unknown = new Error("the link is closed"), wait = 0;
    for (const node of at.r) {
      if (closed) break;
      let settled = false;
      try {
        const session = await dialNode(node, at, token, (ms) => { if (settled) notBefore = Math.max(notBefore, Date.now() + ms); else wait = Math.max(wait, ms); });
        settled = true;
        if (closed) { session.shutdown(); break; }
        const held: Held = { session, token, host: at.h, active: 0, retired: false }, older = current;
        current = held;
        all.add(held);
        if (older) retire(older);
        void session.closed.then(() => { all.delete(held); if (current === held) current = null; if (session.removed && !closed) removed?.(); });
        return held;
      } catch (error) { failure = error; }
    }
    notBefore = Date.now() + wait;
    throw failure;
  }

  /** The link has another credential now. One that is over has none, which replaces nothing. */
  const replaced = (one: Held) => { const token = secret(); return token !== undefined && token !== one.token; };
  const start = (): Promise<Held> => opening ??= open().finally(() => { opening = null; });
  const session = (): Promise<Held> => {
    if (current?.session.state !== "open") return start();
    const stale = replaced(current) || current.host !== descriptor.h;
    if (stale && !opening && Date.now() >= Math.max(replaceAt, notBefore)) start().catch(() => { replaceAt = Date.now() + REPLACE_RETRY_MS; });
    return Promise.resolve(current);
  };

  async function send(input: Parameters<typeof fetch>[0], init: RequestInit = {}): Promise<Response> {
    const url = new URL(input instanceof Request ? input.url : String(input)), signal = init.signal ?? undefined;
    signal?.throwIfAborted();
    const body = typeof init.body === "string" ? Buffer.from(init.body) : init.body instanceof Blob ? init.body : undefined;
    if (init.body != null && body === undefined) throw new TypeError("this route sends a text or a file only");
    const via = await untilAborted(session(), signal);
    signal?.throwIfAborted();
    const headers = Object.fromEntries(new Headers(init.headers));
    if (headers.authorization !== undefined) headers.authorization = `Bearer ${via.token}`;
    return new Promise<Response>((resolve, reject) => {
      const openStream = () => {
        const stream = via.session.openStream();
        via.active += 1;
        stream.once("close", () => { via.active -= 1; endIdle(via); });
        return stream;
      };
      const request = httpRequest({ method: init.method ?? "GET", path: `${url.pathname}${url.search}`, host: url.hostname, createConnection: openStream,
        headers: { ...headers, ...(body ? { "content-length": String(body instanceof Blob ? body.size : body.length) } : {}) } });
      const abort = () => { reject(signal!.reason); request.destroy(); };
      const settle = () => signal?.removeEventListener("abort", abort);
      signal?.addEventListener("abort", abort, { once: true });
      request.on("error", (error) => { reject(error); });
      // Node ends a request that got 101 with only this event.
      request.on("close", () => { settle(); reject(new Error("the other side gave no answer")); });
      request.on("response", (answer: IncomingMessage) => {
        if ((answer.statusCode === 401 || answer.statusCode === 403) && replaced(via)) { reject(new Error("the credential of this session was replaced")); request.destroy(); return via.session.shutdown(); }
        try { resolve(responseOf(answer, init.redirect, bodyIdleMs)); } catch (error) { reject(error); request.destroy(); }
      });
      if (body instanceof Blob) Readable.fromWeb(body.stream() as import("node:stream/web").ReadableStream).on("error", (error) => request.destroy(error)).pipe(request);
      else request.end(body);
    });
  }

  return {
    fetch: send as typeof fetch,
    move(to): void { descriptor = to; },
    close(): void { closed = true; for (const one of all) one.session.shutdown(); current = null; },
  };
}

/** The body of `answer`, which fails once nothing has come for `idleMs`. The time a slow reader takes does not count. */
function untilIdle(answer: IncomingMessage, idleMs: number): Readable {
  let timer: NodeJS.Timeout | undefined;
  const arm = () => {
    clearTimeout(timer);
    timer = setTimeout(() => { if (body.readableLength > 0) arm(); else body.destroy(new Error("the answer stopped coming")); }, idleMs);
    timer.unref();
  };
  const body = new Transform({ transform(chunk: Buffer, _encoding, done) { arm(); done(null, chunk); } });
  arm();
  pipeline(answer, body, () => clearTimeout(timer));
  return body;
}

function responseOf(answer: IncomingMessage, redirect: RequestInit["redirect"], idleMs: number): Response {
  const status = answer.statusCode ?? 0;
  if (redirect === "error" && status >= 300 && status < 400) throw new TypeError("the other side answered with a redirect");
  const headers = new Headers();
  for (const [name, value] of Object.entries(answer.headers)) if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  const bodyless = status === 204 || status === 205 || status === 304;
  if (bodyless) answer.resume();
  return new Response(bodyless ? null : Readable.toWeb(untilIdle(answer, idleMs)) as unknown as ReadableStream, { status, headers });
}

function untilAborted<T>(work: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return work;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}
