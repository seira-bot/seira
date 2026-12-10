#!/usr/bin/env node
// A stand-in on loopback for the WhatsApp Agent Platform API (manual v1): the update poll with its hold and its
// one-poll-per-key rule, send, read and typing, media upload, info, download and delete. Point
// SEIRA_WHATSAPP_AGENT_URL at `url`. Run alone: node --experimental-strip-types server/testing/fake-whatsapp-agent.ts
// [--port N] [--key K] [--push-text]
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

export interface FakeWhatsAppAgentOptions {
  key?: string;
  creator?: string;
  port?: number;
}

type FailRoute = "updates" | "messages" | "statuses" | "media";
interface ForcedAnswer {
  status: number;
  code?: number;
  message?: string;
}

export interface FakeWhatsAppAgent {
  /** What a home gets as SEIRA_WHATSAPP_AGENT_URL. */
  url: string;
  key: string;
  creator: string;
  close(): Promise<void>;
  /** Adds an inbound message for the next poll; fills from=creator, type, id and timestamp when absent. Returns its message id. */
  push(message: Record<string, unknown>): string;
  /** Stores bytes so an inbound media object can point at them; returns the id and the sha256 as base64. */
  addMedia(bytes: Uint8Array, mime: string): { id: string; sha256: string };
  /** The next answers of one route are forced, once each, in order. */
  failNext(route: FailRoute, answer: ForcedAnswer): void;
  /** Makes the key stop working (400/100), as a key made again in WhatsApp does. */
  rotateKey(next: string): void;
  /** `body` is the whole JSON request body. */
  readonly sent: Array<{ to: string; type: string; body: Record<string, unknown> }>;
  readonly statuses: Array<{ messageId: string; typing: boolean }>;
  readonly uploads: Array<{ id: string; mime: string; filename: string; bytes: number }>;
  readonly polls: Array<{ offset: string | null; timeout: number }>;
}

const BASE_PATH = "/agent/v1";
const MAX_BODY_BYTES = 40_000_000;
const DEFAULT_CODES: Record<number, number> = { 400: 100, 401: 190, 403: 131005, 409: 1752041, 429: 130429, 500: 2, 503: 131016 };

const MIME_LIMITS: Array<[RegExp, number]> = [
  [/^image\/(?:jpeg|png)$/, 5_000_000],
  [/^image\/webp$/, 500_000],
  [/^video\/(?:mp4|3gpp)$/, 16_000_000],
  [/^audio\/(?:aac|mp4|mpeg|amr|ogg|opus)$/, 16_000_000],
  [/^(?:application\/(?:pdf|msword|vnd\.[\w.+-]+|octet-stream)|text\/plain)$/, 16_000_000],
];

interface QueuedMessage {
  offset: number;
  message: Record<string, unknown>;
}

interface HeldPoll {
  start: number;
  limit: number;
  res: ServerResponse;
  timer: NodeJS.Timeout;
}

export async function startFakeWhatsAppAgent(options: FakeWhatsAppAgentOptions = {}): Promise<FakeWhatsAppAgent> {
  let key = options.key ?? "fake-wa-key-0001";
  const creator = options.creator ?? "user:1000001";
  const queue: QueuedMessage[] = [];
  const media = new Map<string, { bytes: Buffer; mime: string }>();
  const forced: Record<FailRoute, ForcedAnswer[]> = { updates: [], messages: [], statuses: [], media: [] };
  let nextOffset = 1;
  let counter = 0;
  let held: HeldPoll | null = null;

  const fake: Pick<FakeWhatsAppAgent, "sent" | "statuses" | "uploads" | "polls"> = { sent: [], statuses: [], uploads: [], polls: [] };

  const json = (res: ServerResponse, status: number, body: unknown) => {
    const text = JSON.stringify(body);
    res.writeHead(status, { "content-type": "application/json", "content-length": Buffer.byteLength(text) });
    res.end(text);
  };
  const fail = (res: ServerResponse, status: number, code: number, message = `(#${code}) Forced`) =>
    json(res, status, { error: { message, type: "OAuthException", code, fbtrace_id: "fake-trace" } });

  const updatesBody = (entries: QueuedMessage[]) => ({
    object: "whatsapp_agent_platform",
    entry: entries.map((entry) => ({
      id: "1",
      changes: [{
        field: "messages",
        value: {
          messaging_product: "whatsapp",
          contacts: [{ wa_id: entry.message.from, profile: { name: "Fake" } }],
          messages: [entry.message],
        },
      }],
    })),
    next_offset: entries.at(-1)!.offset + 1,
  });

  const release = (poll: HeldPoll, status: number, body?: unknown) => {
    clearTimeout(poll.timer);
    if (held === poll) held = null;
    if (poll.res.writableEnded) return;
    if (status === 204) {
      poll.res.writeHead(204);
      poll.res.end();
    } else if (status === 200) json(poll.res, 200, body);
    else fail(poll.res, status, DEFAULT_CODES[status] ?? status);
  };

  const readBody = (req: IncomingMessage): Promise<Buffer> =>
    new Promise((resolve, reject) => {
      const chunks: Buffer[] = [];
      let total = 0;
      req.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > MAX_BODY_BYTES) {
          reject(new Error("body too large"));
          req.destroy();
          return;
        }
        chunks.push(chunk);
      });
      req.on("end", () => resolve(Buffer.concat(chunks)));
      req.on("error", reject);
    });

  const mediaIdOf = (body: Record<string, unknown>, type: string): string | null => {
    const part = body[type];
    return typeof part === "object" && part !== null && typeof (part as { id?: unknown }).id === "string" ? (part as { id: string }).id : null;
  };

  const handlePoll = (req: IncomingMessage, res: ServerResponse, url: URL) => {
    const offsetParam = url.searchParams.get("offset");
    const timeout = Math.min(25, Math.max(0, Number(url.searchParams.get("timeout") ?? "0") || 0));
    const limit = Math.min(100, Math.max(1, Number(url.searchParams.get("limit") ?? "100") || 100));
    if (offsetParam !== null && !/^\d+$/.test(offsetParam)) return fail(res, 400, 131009, "offset");
    fake.polls.push({ offset: offsetParam, timeout });
    if (held) release(held, 409);
    const start = offsetParam === null ? nextOffset : Math.max(1, Number(offsetParam));
    const ready = queue.filter((entry) => entry.offset >= start).slice(0, limit);
    if (ready.length > 0) return json(res, 200, updatesBody(ready));
    if (timeout === 0) {
      res.writeHead(204);
      res.end();
      return;
    }
    const poll: HeldPoll = { start, limit, res, timer: setTimeout(() => release(poll, 204), timeout * 1000) };
    poll.timer.unref();
    held = poll;
    req.on("close", () => {
      if (held === poll) {
        clearTimeout(poll.timer);
        held = null;
      }
    });
  };

  const handleSend = async (req: IncomingMessage, res: ServerResponse) => {
    let body: Record<string, unknown>;
    try {
      body = JSON.parse((await readBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      return fail(res, 400, 131009, "(#131009) Malformed body");
    }
    const to = body.to;
    const type = body.type;
    if (typeof to !== "string" || typeof type !== "string" || typeof body[type] !== "object" || body[type] === null) {
      return fail(res, 400, 131009, "(#131009) Missing field");
    }
    if (to !== creator) return fail(res, 403, 131005);
    const text = (body.text as { body?: unknown } | undefined)?.body;
    if (type === "text" && (typeof text !== "string" || text.length === 0 || text.length > 4096)) return fail(res, 400, 100, "text.body");
    const caption = (body[type] as { caption?: unknown }).caption;
    if (typeof caption === "string" && caption.length > 1024) return fail(res, 400, 100, `${type}.caption`);
    if (type !== "text") {
      const id = mediaIdOf(body, type);
      if (id === null || !media.has(id)) return fail(res, 400, 131009, "(#131009) Unknown media id");
    }
    fake.sent.push({ to, type, body });
    counter += 1;
    json(res, 200, {
      messaging_product: "whatsapp",
      contacts: [{ input: to, wa_id: to }],
      messages: [{ id: `wamid.FAKESENT${counter}` }],
    });
  };

  const handleStatus = async (req: IncomingMessage, res: ServerResponse) => {
    let body: Record<string, unknown>;
    try {
      body = JSON.parse((await readBody(req)).toString("utf8")) as Record<string, unknown>;
    } catch {
      return fail(res, 400, 131009, "(#131009) Malformed body");
    }
    if (body.status !== "read" || typeof body.message_id !== "string") return fail(res, 400, 131009, "(#131009) Missing field");
    fake.statuses.push({ messageId: body.message_id, typing: typeof body.typing_indicator === "object" && body.typing_indicator !== null });
    json(res, 200, { success: true });
  };

  const handleUpload = async (req: IncomingMessage, res: ServerResponse) => {
    let form: FormData;
    try {
      const body = await readBody(req);
      form = await new Response(new Uint8Array(body), { headers: { "content-type": req.headers["content-type"] ?? "" } }).formData();
    } catch {
      return fail(res, 400, 131009, "(#131009) Malformed upload");
    }
    const file = form.get("file");
    const type = form.get("type");
    if (typeof file === "string" || file === null || typeof type !== "string") return fail(res, 400, 131009, "(#131009) Missing field");
    const bytes = Buffer.from(await file.arrayBuffer());
    const limit = MIME_LIMITS.find(([pattern]) => pattern.test(type))?.[1];
    if (limit === undefined || bytes.length > limit) return fail(res, 400, 131053, "(#131053) Media upload error");
    counter += 1;
    const id = `fakemedia${counter}`;
    media.set(id, { bytes, mime: type });
    fake.uploads.push({ id, mime: type, filename: file.name, bytes: bytes.length });
    json(res, 200, { id });
  };

  const handleMedia = (req: IncomingMessage, res: ServerResponse, rest: string) => {
    const entry = media.get(decodeURIComponent(rest));
    if (!entry) return fail(res, 400, 100, "(#100) Unsupported get request");
    if (req.method === "DELETE") {
      media.delete(decodeURIComponent(rest));
      return json(res, 200, { success: true });
    }
    json(res, 200, {
      messaging_product: "whatsapp",
      id: decodeURIComponent(rest),
      url: `${origin()}${BASE_PATH}/media-bytes/${encodeURIComponent(decodeURIComponent(rest))}`,
      mime_type: entry.mime,
      sha256: createHash("sha256").update(entry.bytes).digest("hex"),
      file_size: entry.bytes.length,
    });
  };

  const server = createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (!url.pathname.startsWith(`${BASE_PATH}/`)) return fail(res, 404, 100, "Unknown path");
      const route = url.pathname.slice(BASE_PATH.length + 1);
      const auth = req.headers.authorization;
      if (!auth || !/^Bearer\s+\S+$/.test(auth)) return fail(res, 401, 190, "(#190) Missing authorization");
      if (auth.replace(/^Bearer\s+/, "") !== key) return fail(res, 400, 100, "(#100) Invalid key");
      const group: FailRoute | null = route === "updates" ? "updates" : route === "messages" ? "messages" : route === "statuses" ? "statuses" : route === "media" || route.startsWith("media/") || route.startsWith("media-bytes/") ? "media" : null;
      const answer = group ? forced[group].shift() : undefined;
      if (answer) return fail(res, answer.status, answer.code ?? DEFAULT_CODES[answer.status] ?? answer.status, answer.message);
      if (route === "updates" && req.method === "GET") return handlePoll(req, res, url);
      if (route === "messages" && req.method === "POST") return handleSend(req, res);
      if (route === "statuses" && req.method === "POST") return handleStatus(req, res);
      if (route === "media" && req.method === "POST") return handleUpload(req, res);
      if (route.startsWith("media/") && (req.method === "GET" || req.method === "DELETE")) return handleMedia(req, res, route.slice("media/".length));
      if (route.startsWith("media-bytes/") && req.method === "GET") {
        const entry = media.get(decodeURIComponent(route.slice("media-bytes/".length)));
        if (!entry) return fail(res, 404, 100, "(#100) Unknown media");
        res.writeHead(200, { "content-type": entry.mime, "content-length": entry.bytes.length });
        res.end(entry.bytes);
        return;
      }
      fail(res, 404, 100, "Unknown route");
    })().catch(() => {
      if (!res.writableEnded) fail(res, 500, 2, "Fake failure");
    });
  });

  const origin = () => `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.port ?? 0, "127.0.0.1", () => resolve());
  });

  return {
    url: `${origin()}${BASE_PATH}`,
    get key() {
      return key;
    },
    creator,
    ...fake,
    close: () =>
      new Promise<void>((resolve) => {
        if (held) release(held, 204);
        server.close(() => resolve());
        server.closeAllConnections();
      }),
    push(message) {
      counter += 1;
      const id = typeof message.id === "string" ? message.id : `wamid.FAKE${counter}`;
      const full = { from: creator, type: "text", timestamp: String(Math.floor(Date.now() / 1000)), ...message, id };
      queue.push({ offset: nextOffset, message: full });
      nextOffset += 1;
      if (held) {
        const ready = queue.filter((entry) => entry.offset >= held!.start).slice(0, held.limit);
        if (ready.length > 0) release(held, 200, updatesBody(ready));
      }
      return id;
    },
    addMedia(bytes, mime) {
      counter += 1;
      const id = `fakemedia${counter}`;
      const buffer = Buffer.from(bytes);
      media.set(id, { bytes: buffer, mime });
      return { id, sha256: createHash("sha256").update(buffer).digest("base64") };
    },
    failNext(route, answer) {
      forced[route].push(answer);
    },
    rotateKey(next) {
      key = next;
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const args = process.argv.slice(2);
  const valueOf = (flag: string) => {
    const at = args.indexOf(flag);
    return at >= 0 ? args[at + 1] : undefined;
  };
  const port = valueOf("--port");
  const fake = await startFakeWhatsAppAgent({ ...(valueOf("--key") ? { key: valueOf("--key")! } : {}), ...(port ? { port: Number(port) } : {}) });
  console.log(JSON.stringify({ url: fake.url, key: fake.key, creator: fake.creator }));
  if (args.includes("--push-text")) {
    createInterface({ input: process.stdin }).on("line", (line) => {
      if (line.trim()) fake.push({ type: "text", text: { body: line } });
    });
  }
  const stop = () => void fake.close().then(() => process.exit(0));
  process.on("SIGINT", stop);
  process.on("SIGTERM", stop);
}
