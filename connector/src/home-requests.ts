// The Admin's HTTP requests to the home, one per stream it opens: each is read up to its end, written to the audit log
// with the home's answer, and passed to the home's edge on this server's loopback, the only place a stream can reach.
// A second request on the same stream, a protocol upgrade or a chunked body is refused, so nothing passes unrecorded.
import { Transform, type Duplex, type TransformCallback } from "node:stream";

import { auditRequest, pairingMember, type AuditEvent } from "./audit.ts";

const MAX_HEAD_BYTES = 16 * 1024;
/** The body of a pairing request is read whole for the audit log (the member it opens a session for); a larger one is refused. */
const MAX_RECORDED_BODY = 64 * 1024;
const METHODS = new Set(["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]);
const PAIRING = "/api/cloud/pairing";

export interface RequestHead {
  method: string;
  target: string;
  length: number;
}

/** The request line and the headers that matter here, or why the request is refused. */
export function parseHead(head: string): { ok: true; head: RequestHead } | { ok: false; why: string } {
  const lines = head.split("\r\n");
  const match = /^([A-Z]{3,7}) (\/[^\s]*) HTTP\/1\.1$/.exec(lines[0] ?? "");
  if (!match || !METHODS.has(match[1]!)) return { ok: false, why: "not an HTTP/1.1 request Seira may send" };
  let length = 0;
  for (const line of lines.slice(1)) {
    const colon = line.indexOf(":");
    if (colon <= 0) return { ok: false, why: "a malformed header" };
    const name = line.slice(0, colon).trim().toLowerCase();
    const value = line.slice(colon + 1).trim();
    if (name === "upgrade") return { ok: false, why: "a protocol upgrade" };
    if (name === "transfer-encoding") return { ok: false, why: "a chunked body" };
    if (name === "content-length") {
      if (!/^\d{1,15}$/.test(value)) return { ok: false, why: "a malformed content-length" };
      length = Number(value);
    }
  }
  return { ok: true, head: { method: match[1]!, target: match[2]!, length } };
}

/** The home routes on `new URL(target).pathname`: a path that parsing rewrites could reach a route the gate never saw. */
function plainPath(target: string): boolean {
  const path = target.split("?")[0]!;
  try {
    return new URL(path, "http://home.invalid").pathname === path;
  } catch {
    return false;
  }
}

/** Why a gate refused a request; `status` is the HTTP status the Admin is told, `head` the request line when it was read. */
export class GateError extends Error {
  readonly status: number;
  readonly head: RequestHead | null;

  constructor(message: string, status = 400, head: RequestHead | null = null) {
    super(message);
    this.status = status;
    this.head = head;
  }
}

/**
 * Passes exactly one request through, then refuses anything more. With `onPairing`, a pairing request is held whole
 * until its body has arrived: `onPairing` writes the audit line, and only when it returns true does the request move on.
 */
export class RequestGate extends Transform {
  #head: Buffer = Buffer.alloc(0);
  #parsed: RequestHead | null = null;
  #remaining = 0;
  #held: { head: Buffer; body: Buffer[] } | null = null;
  readonly #onHead: (head: RequestHead) => void;
  readonly #onBody: (body: string | null) => void;
  readonly #onPairing: ((head: RequestHead, body: string) => boolean) | undefined;

  constructor(onHead: (head: RequestHead) => void, onBody: (body: string | null) => void, onPairing?: (head: RequestHead, body: string) => boolean) {
    super();
    this.#onHead = onHead;
    this.#onBody = onBody;
    this.#onPairing = onPairing;
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    let rest = chunk;
    if (!this.#parsed) {
      this.#head = Buffer.concat([this.#head, rest]);
      const end = this.#head.indexOf("\r\n\r\n");
      if (end < 0) return done(this.#head.length > MAX_HEAD_BYTES ? new Error("the request head is too large") : null);
      const parsed = parseHead(this.#head.subarray(0, end).toString("latin1"));
      if (!parsed.ok) return done(new Error(parsed.why));
      if (!plainPath(parsed.head.target)) return done(new GateError("a path the home would read as another path", 400, parsed.head));
      const held = this.#onPairing !== undefined && parsed.head.method === "POST" && parsed.head.target.split("?")[0] === PAIRING;
      if (held && parsed.head.length > MAX_RECORDED_BODY) return done(new GateError("the pairing request is too large to record", 413, parsed.head));
      this.#parsed = parsed.head;
      this.#remaining = parsed.head.length;
      const head = this.#head.subarray(0, end + 4);
      rest = this.#head.subarray(end + 4);
      this.#head = Buffer.alloc(0);
      if (held) this.#held = { head, body: [] };
      else {
        this.push(head);
        this.#onHead(parsed.head);
      }
      if (this.#remaining === 0 && !this.#release(done)) return;
    }
    if (rest.length > this.#remaining) return done(new Error("a second request on one stream"));
    if (rest.length > 0) {
      this.#remaining -= rest.length;
      if (this.#held) this.#held.body.push(rest);
      else this.push(rest);
      if (this.#remaining === 0 && !this.#release(done)) return;
    }
    done();
  }

  override _flush(done: TransformCallback): void {
    done(this.#held ? new GateError("the request ended before its body", 400, this.#parsed) : null);
  }

  /** The request is whole. False when a held pairing was refused: `done` has then been called with the error. */
  #release(done: TransformCallback): boolean {
    const held = this.#held;
    if (!held) {
      this.#onBody(null);
      return true;
    }
    this.#held = null;
    const body = Buffer.concat(held.body);
    if (!this.#onPairing!(this.#parsed!, body.toString("utf8"))) {
      done(new GateError("the audit log cannot be written", 503, this.#parsed));
      return false;
    }
    this.push(held.head);
    if (body.length > 0) this.push(body);
    this.#onHead(this.#parsed!);
    this.#onBody(body.toString("utf8"));
    return true;
  }
}

/** Reads the status code off the first bytes of the home's answer and passes everything on. */
export class StatusTap extends Transform {
  #seen: Buffer | null = Buffer.alloc(0);
  readonly #onStatus: (status: number) => void;

  constructor(onStatus: (status: number) => void) {
    super();
    this.#onStatus = onStatus;
  }

  override _transform(chunk: Buffer, _encoding: BufferEncoding, done: TransformCallback): void {
    if (this.#seen) {
      this.#seen = Buffer.concat([this.#seen, chunk]);
      const line = /^HTTP\/1\.[01] (\d{3})/.exec(this.#seen.subarray(0, 32).toString("latin1"));
      if (line || this.#seen.length >= 32) {
        this.#onStatus(line ? Number(line[1]) : 0);
        this.#seen = null;
      }
    }
    done(null, chunk);
  }
}

const WORDS: Record<number, string> = { 400: "Bad Request", 413: "Payload Too Large", 502: "Bad Gateway", 503: "Service Unavailable" };
const reply = (status: number) => `HTTP/1.1 ${status} ${WORDS[status] ?? "Error"}\r\ncontent-length: 0\r\nconnection: close\r\n\r\n`;

/** Serves one stream the Admin opened: the request it carries goes to the home, its answer comes back, both recorded. */
export function serveRequest(stream: Duplex, accept: () => void, options: { connectHome: () => Promise<Duplex>; record: (event: AuditEvent) => boolean }): void {
  let head: RequestHead | null = null;
  let body: string | null = null;
  let piped = false;
  let refused = false;
  let recorded = false;
  // A pairing's body has passed the gate before the home is asked for anything, so it is known when the status is.
  const record = (status: number) => {
    if (recorded || !head) return;
    recorded = true;
    options.record(auditRequest(head.method, head.target, status, body));
  };
  const gate = new RequestGate((parsed) => {
    head = parsed;
    options.connectHome().then((home) => {
      if (stream.destroyed || refused) return void home.destroy();
      piped = true;
      home.on("error", () => stream.destroy());
      home.on("close", () => {
        record(0);
        if (!stream.writableEnded) stream.end();
      });
      stream.on("close", () => home.destroy());
      gate.pipe(home);
      home.pipe(new StatusTap(record)).pipe(stream);
    }, () => {
      record(502);
      stream.end(reply(502));
    });
  }, (read) => {
    body = read;
  }, (parsed, text) => options.record({
    event: "pairing", by: "admin", method: parsed.method, path: parsed.target.split("?")[0]!.slice(0, 200), member: pairingMember(text),
  }));
  gate.on("error", (error) => {
    const status = error instanceof GateError ? error.status : 400;
    if (error instanceof GateError) head ??= error.head;
    refused = true;
    record(status);
    if (piped) stream.destroy();
    else if (!stream.destroyed) stream.end(reply(status));
  });
  accept();
  stream.pipe(gate);
}
