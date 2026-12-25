import { ERROR_CODE_BY_FAILURE, type ErrorCode, type ErrorFailureKey } from "../../shared/error-codes.ts";

export type WaAgentErrorKind =
  | "key_rejected"
  | "used_elsewhere"
  | "rate_limited"
  | "unreachable"
  | "not_creator"
  | "uncertain"
  | "bad_request"
  | "too_big";

const FAILURE = {
  key_rejected: "whatsapp.key_rejected",
  used_elsewhere: "whatsapp.used_elsewhere",
  rate_limited: "whatsapp.rate_limited",
  unreachable: "whatsapp.unreachable",
  not_creator: "whatsapp.not_creator",
  uncertain: "whatsapp.uncertain",
  bad_request: "whatsapp.bad_request",
  too_big: "whatsapp.bad_request",
} as const satisfies Record<WaAgentErrorKind, ErrorFailureKey>;

export const waAgentFailureCode = (kind: WaAgentErrorKind): ErrorCode => ERROR_CODE_BY_FAILURE[FAILURE[kind]].code;

/** The message names only the HTTP status and the numeric code: never a key, an id, or upstream text. */
export class WaAgentError extends Error {
  readonly kind: WaAgentErrorKind;
  readonly status?: number;
  readonly code?: number;

  constructor(kind: WaAgentErrorKind, message: string, details: { status?: number; code?: number } = {}) {
    super(message);
    this.name = "WaAgentError";
    this.kind = kind;
    if (details.status !== undefined) this.status = details.status;
    if (details.code !== undefined) this.code = details.code;
  }
}

export interface WaInboundMedia {
  id: string;
  mime_type?: string;
  sha256?: string;
  caption?: string;
  filename?: string;
  voice?: boolean;
  animated?: boolean;
}

export interface WaInboundMessage {
  from: string;
  id: string;
  timestamp?: string;
  type: string;
  text?: { body: string };
  image?: WaInboundMedia;
  audio?: WaInboundMedia;
  video?: WaInboundMedia;
  document?: WaInboundMedia;
  sticker?: WaInboundMedia;
  reaction?: { message_id: string; emoji: string };
}

export interface WaStatusUpdate {
  id: string;
  status: string;
  recipient_id?: string;
}

export interface WaUpdates {
  messages: WaInboundMessage[];
  statuses: WaStatusUpdate[];
  /** Decimal string of the upstream int64; null when the poll timed out with nothing (204). */
  nextOffset: string | null;
}

export type WaSendPayload =
  | { type: "text"; text: { body: string } }
  | { type: "image"; image: { id: string; caption?: string } }
  | { type: "video"; video: { id: string; caption?: string } }
  | { type: "document"; document: { id: string; caption?: string; filename?: string } }
  | { type: "audio"; audio: { id: string } };

export interface WaMediaInfo {
  url: string;
  mimeType?: string;
  sha256Hex?: string;
  fileSize?: number;
}

export interface WaAgentClientOptions {
  baseUrl: string;
  key: string;
  fetchImpl?: typeof fetch;
  /** Waits before a retry after 429; tests pass a fake. */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export interface WaAgentClient {
  pollUpdates(input: { offset?: string; fromStart?: boolean; timeout: number; limit?: number; signal?: AbortSignal }): Promise<WaUpdates>;
  sendMessage(to: string, payload: WaSendPayload, signal?: AbortSignal): Promise<{ id: string }>;
  sendStatus(messageId: string, typing: boolean, signal?: AbortSignal): Promise<void>;
  uploadMedia(file: { bytes: Uint8Array; mime: string; filename: string }, signal?: AbortSignal): Promise<{ id: string }>;
  mediaInfo(id: string, signal?: AbortSignal): Promise<WaMediaInfo>;
  downloadMedia(url: string, maxBytes: number, signal?: AbortSignal): Promise<Buffer>;
  deleteMedia(id: string, signal?: AbortSignal): Promise<void>;
}

type Route = "updates" | "messages" | "statuses" | "upload" | "media" | "download";

const RATE_LIMIT_WAIT_MS = 60_000;
const RATE_LIMIT_WAITS = 3;
const CALL_TIMEOUT_MS = 60_000;
const POLL_EXTRA_MS = 15_000;
const OFFSET_PATTERN = /^[1-9][0-9]*$/;
const NEXT_OFFSET_PATTERN = /"next_offset"\s*:\s*(\d+)/g;

const defaultSleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason);
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", onAbort, { once: true });
  });

const answered = (status: number, code: number | undefined): string =>
  code === undefined ? `WhatsApp answered ${status}` : `WhatsApp answered ${status} (code ${code})`;

function parseError(text: string): { code?: number; message?: string } {
  try {
    const error = (JSON.parse(text) as { error?: { code?: unknown; message?: unknown } } | null)?.error;
    return {
      ...(typeof error?.code === "number" ? { code: error.code } : {}),
      ...(typeof error?.message === "string" ? { message: error.message } : {}),
    };
  } catch {
    return {};
  }
}

function mapError(route: Route, status: number, code: number | undefined, message: string | undefined): WaAgentError {
  const fail = (kind: WaAgentErrorKind) => new WaAgentError(kind, answered(status, code), { status, ...(code !== undefined ? { code } : {}) });
  if (status === 401) return fail("key_rejected");
  if (status === 409 && code === 1752041) return fail("used_elsewhere");
  if (status === 403 && code === 131005) return fail("not_creator");
  if (status === 400 && code === 131053) return fail("too_big");
  if (status === 400 && code === 100) {
    if (route === "updates" || route === "statuses" || route === "upload") return fail("key_rejected");
    if (route === "messages") return fail(message?.startsWith("(#") ? "key_rejected" : "bad_request");
    return fail("bad_request");
  }
  if (status === 503) return fail("unreachable");
  if (status >= 500) return fail(route === "messages" && status === 500 ? "uncertain" : "unreachable");
  return fail("bad_request");
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const str = (value: unknown): string | undefined => (typeof value === "string" ? value : undefined);

function inboundMedia(value: unknown): WaInboundMedia | undefined {
  if (!isRecord(value) || typeof value.id !== "string") return undefined;
  const media: WaInboundMedia = { id: value.id };
  const mime = str(value.mime_type);
  const sha = str(value.sha256);
  const caption = str(value.caption);
  const filename = str(value.filename);
  if (mime !== undefined) media.mime_type = mime;
  if (sha !== undefined) media.sha256 = sha;
  if (caption !== undefined) media.caption = caption;
  if (filename !== undefined) media.filename = filename;
  if (typeof value.voice === "boolean") media.voice = value.voice;
  if (typeof value.animated === "boolean") media.animated = value.animated;
  return media;
}

function inboundMessage(raw: unknown): WaInboundMessage | null {
  if (!isRecord(raw) || typeof raw.from !== "string" || typeof raw.id !== "string" || typeof raw.type !== "string") return null;
  const message: WaInboundMessage = { from: raw.from, id: raw.id, type: raw.type };
  const timestamp = typeof raw.timestamp === "number" ? String(raw.timestamp) : str(raw.timestamp);
  if (timestamp !== undefined) message.timestamp = timestamp;
  if (isRecord(raw.text) && typeof raw.text.body === "string") message.text = { body: raw.text.body };
  for (const kind of ["image", "audio", "video", "document", "sticker"] as const) {
    const media = inboundMedia(raw[kind]);
    if (media) message[kind] = media;
  }
  if (isRecord(raw.reaction) && typeof raw.reaction.message_id === "string" && typeof raw.reaction.emoji === "string") {
    message.reaction = { message_id: raw.reaction.message_id, emoji: raw.reaction.emoji };
  }
  return message;
}

function parseUpdates(text: string): WaUpdates {
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    throw new WaAgentError("unreachable", "WhatsApp answered 200 with an unreadable body", { status: 200 });
  }
  const messages: WaInboundMessage[] = [];
  const statuses: WaStatusUpdate[] = [];
  const entries = isRecord(body) && Array.isArray(body.entry) ? body.entry : [];
  for (const entry of entries) {
    const changes = isRecord(entry) && Array.isArray(entry.changes) ? entry.changes : [];
    for (const change of changes) {
      const value = isRecord(change) ? change.value : undefined;
      if (!isRecord(value)) continue;
      for (const raw of Array.isArray(value.messages) ? value.messages : []) {
        const message = inboundMessage(raw);
        if (message) messages.push(message);
      }
      for (const raw of Array.isArray(value.statuses) ? value.statuses : []) {
        if (!isRecord(raw) || typeof raw.id !== "string" || typeof raw.status !== "string") continue;
        const status: WaStatusUpdate = { id: raw.id, status: raw.status };
        const recipient = str(raw.recipient_id);
        if (recipient !== undefined) status.recipient_id = recipient;
        statuses.push(status);
      }
    }
  }
  const matches = [...text.matchAll(NEXT_OFFSET_PATTERN)];
  return { messages, statuses, nextOffset: matches.at(-1)?.[1] ?? null };
}

function parseJsonRecord(text: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(text) as unknown;
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

async function readCapped(response: Response, maxBytes: number): Promise<Buffer> {
  const tooBig = () => new WaAgentError("too_big", "The file is larger than the limit", { status: response.status });
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => undefined);
    throw tooBig();
  }
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => undefined);
      throw tooBig();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks);
}

/** The WhatsApp Agent Platform manual (version 1, 2026-08-25, "Download media") serves media bytes from this host. */
export const WHATSAPP_AGENT_MEDIA_HOST = "lookaside.fbsbx.com";

/** Security invariant: the key goes only to the API origin or to the documented media host over https on its default port. */
export function mediaUrlAllowed(target: URL, apiOrigin: string): boolean {
  if (target.username || target.password) return false;
  if (target.origin === apiOrigin) return true;
  return target.protocol === "https:" && target.port === "" && target.hostname === WHATSAPP_AGENT_MEDIA_HOST;
}

export function createWaAgentClient(options: WaAgentClientOptions): WaAgentClient {
  const base = options.baseUrl.replace(/\/+$/, "");
  const baseOrigin = new URL(base).origin;
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const authorization = `Bearer ${options.key}`;

  interface Request {
    route: Route;
    method: "GET" | "POST" | "DELETE";
    url: string;
    json?: unknown;
    form?: FormData;
    signal?: AbortSignal;
    timeoutMs: number;
    maxBytes?: number;
    uncertainOnFailure?: boolean;
  }

  async function exchange(request: Request): Promise<{ text: string; bytes: Buffer }> {
    let waits = 0;
    for (;;) {
      const timeout = AbortSignal.timeout(request.timeoutMs);
      const signal = request.signal ? AbortSignal.any([request.signal, timeout]) : timeout;
      const headers: Record<string, string> = { Authorization: authorization };
      let body: string | FormData | undefined;
      if (request.json !== undefined) {
        headers["Content-Type"] = "application/json";
        body = JSON.stringify(request.json);
      } else if (request.form) {
        body = request.form;
      }
      let status: number;
      let text = "";
      let bytes: Buffer = Buffer.alloc(0);
      try {
        const response = await fetchImpl(request.url, { method: request.method, headers, ...(body !== undefined ? { body } : {}), redirect: "manual", signal });
        status = response.status;
        if (response.status >= 200 && response.status < 300 && request.maxBytes !== undefined) bytes = await readCapped(response, request.maxBytes);
        else text = await response.text();
      } catch (error) {
        if (error instanceof WaAgentError) throw error;
        if (request.signal?.aborted) throw error;
        throw new WaAgentError(request.uncertainOnFailure ? "uncertain" : "unreachable", "WhatsApp could not be reached");
      }
      if (status >= 200 && status < 300) return { text, bytes };
      const { code, message } = parseError(text);
      if (status === 429) {
        if (waits >= RATE_LIMIT_WAITS) throw new WaAgentError("rate_limited", answered(status, code), { status, ...(code !== undefined ? { code } : {}) });
        waits += 1;
        await sleep(RATE_LIMIT_WAIT_MS, request.signal);
        continue;
      }
      throw mapError(request.route, status, code, message);
    }
  }

  return {
    async pollUpdates({ offset, fromStart, timeout, limit, signal }) {
      if (offset !== undefined && !OFFSET_PATTERN.test(offset)) throw new TypeError("offset must be a positive decimal integer");
      const wait = Math.min(25, Math.max(0, Math.floor(timeout)));
      const query = new URLSearchParams();
      if (offset !== undefined) query.set("offset", offset);
      else if (fromStart) query.set("offset", "0");
      if (limit !== undefined) query.set("limit", String(Math.min(100, Math.max(1, Math.floor(limit)))));
      query.set("timeout", String(wait));
      const request: Request = { route: "updates", method: "GET", url: `${base}/updates?${query}`, timeoutMs: wait * 1000 + POLL_EXTRA_MS };
      if (signal) request.signal = signal;
      const response = await exchange(request);
      if (response.text.length === 0) return { messages: [], statuses: [], nextOffset: null };
      return parseUpdates(response.text);
    },

    async sendMessage(to, payload, signal) {
      const request: Request = {
        route: "messages",
        method: "POST",
        url: `${base}/messages`,
        json: { messaging_product: "whatsapp", to, ...payload },
        timeoutMs: CALL_TIMEOUT_MS,
        uncertainOnFailure: true,
      };
      if (signal) request.signal = signal;
      const { text } = await exchange(request);
      const messages = parseJsonRecord(text)?.messages;
      const id = Array.isArray(messages) && isRecord(messages[0]) ? messages[0].id : undefined;
      if (typeof id !== "string") throw new WaAgentError("uncertain", "WhatsApp answered 200 without a message id", { status: 200 });
      return { id };
    },

    async sendStatus(messageId, typing, signal) {
      const request: Request = {
        route: "statuses",
        method: "POST",
        url: `${base}/statuses`,
        json: { messaging_product: "whatsapp", status: "read", message_id: messageId, ...(typing ? { typing_indicator: { type: "text" } } : {}) },
        timeoutMs: CALL_TIMEOUT_MS,
      };
      if (signal) request.signal = signal;
      await exchange(request);
    },

    async uploadMedia(file, signal) {
      const form = new FormData();
      form.set("messaging_product", "whatsapp");
      form.set("type", file.mime);
      form.set("file", new Blob([file.bytes as Uint8Array<ArrayBuffer>], { type: file.mime }), file.filename);
      const request: Request = { route: "upload", method: "POST", url: `${base}/media`, form, timeoutMs: CALL_TIMEOUT_MS };
      if (signal) request.signal = signal;
      const { text } = await exchange(request);
      const id = parseJsonRecord(text)?.id;
      if (typeof id !== "string" || id.length === 0) throw new WaAgentError("unreachable", "WhatsApp answered 200 without a media id", { status: 200 });
      return { id };
    },

    async mediaInfo(id, signal) {
      const request: Request = { route: "media", method: "GET", url: `${base}/media/${encodeURIComponent(id)}`, timeoutMs: CALL_TIMEOUT_MS };
      if (signal) request.signal = signal;
      const { text } = await exchange(request);
      const body = parseJsonRecord(text);
      if (!body || typeof body.url !== "string") throw new WaAgentError("bad_request", "WhatsApp answered 200 without a media address", { status: 200 });
      const info: WaMediaInfo = { url: body.url };
      if (typeof body.mime_type === "string") info.mimeType = body.mime_type;
      if (typeof body.sha256 === "string") info.sha256Hex = body.sha256;
      if (typeof body.file_size === "number") info.fileSize = body.file_size;
      else if (typeof body.file_size === "string" && /^\d+$/.test(body.file_size)) info.fileSize = Number(body.file_size);
      return info;
    },

    async downloadMedia(url, maxBytes, signal) {
      let target: URL;
      try {
        target = new URL(url);
      } catch {
        throw new WaAgentError("bad_request", "The media address is not allowed");
      }
      if (!mediaUrlAllowed(target, baseOrigin)) throw new WaAgentError("bad_request", "The media address is not allowed");
      const request: Request = { route: "download", method: "GET", url: target.href, timeoutMs: CALL_TIMEOUT_MS, maxBytes };
      if (signal) request.signal = signal;
      return (await exchange(request)).bytes;
    },

    async deleteMedia(id, signal) {
      const request: Request = { route: "media", method: "DELETE", url: `${base}/media/${encodeURIComponent(id)}`, timeoutMs: CALL_TIMEOUT_MS };
      if (signal) request.signal = signal;
      await exchange(request);
    },
  };
}
