/**
 * The wire contract between a server and the service where invited guests edit a document.
 *
 * The server opens one WebSocket to the service (`/v1/document-guests`, subprotocol `seira-document-guests.v1`) and sends
 * the channel's own credential as a bearer (`seira_gc_` and 32 random bytes, base64url). It opens nothing else, and no
 * other credential opens the channel. Every message is one JSON text.
 *
 * Server to service:
 * - `open {session, document}` starts a session, and comes again after each reconnect. `document` is the id of its link.
 * - `version {session, seq, title, blocks}` is the whole document, at most one every 3 seconds. A picture is a caption.
 * - `result {session, writeId, seq}` or `{session, writeId, code}` answers a write. `seq` is the change it became. The
 *   version with that `seq` or a later one shows it, and can come before the answer. `code` is a short word, never content.
 * - `close {session}` ends a session. It comes again until the service confirms.
 *
 * Service to server:
 * - `write {session, writeId, editor, tab, base, ops}`: `editor` is the id of a person for this link only, `tab` a random name
 *   of the page they type in, and `writeId` is `<tab>_<count>`, counted up by the page. `base` is the `seq` of the version
 *   the page showed. A page sends one write at a time and waits for the version that shows it. A write without an
 *   answer comes again as it was: the server applies a `writeId` once, and answers a repeat the same way or as too old. After
 *   `guest_rate`, `failed`, `not_ready` (no version went out since the server started) and `on_hold` (every write gets it while
 *   the owner has to look at a change of their own), the same write can come again later.
 * - `editors {session, count}` says how many people edit now.
 * - `closed {session}` answers `close`, or says that the service ended the session. It never opens that session again.
 *
 * The service checks who a guest is and what they may open. A message of either side with other fields is no message.
 */
import { randomBytes } from "node:crypto";
import { WebSocket } from "ws";
import { z } from "zod";

import { DOCUMENT_LIMITS as L, DOCUMENT_SAVE_KEY_PATTERN, type DocumentBlock, type DocumentBlockContent } from "../../shared/document.ts";

export const GUEST_CHANNEL_PATH = "/v1/document-guests";
export const GUEST_CHANNEL_PROTOCOL = "seira-document-guests.v1";
export const newGuestCredential = (): string => `seira_gc_${randomBytes(32).toString("base64url")}`;
const GUEST_CREDENTIAL = /^seira_gc_[A-Za-z0-9_-]{43}$/;
const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
/** The ops of a write have a lower limit of their own. This one leaves room for how the service writes its JSON. */
const MESSAGE_MAX_BYTES = 4 * L.guestBytes;
/** Room for a version of each open document. A service that lets more wait does not read. */
const WAITING_MAX_BYTES = 32 * 1024 * 1024;
/** On a slow connection a ping waits behind a large version, so one late answer does not end it. */
const MISSED_MAX = 4;
/** With one ping unanswered for a whole beat, the service counts as out of reach, though the connection may still recover. */
const QUIET_MISSED = 2;

export type GuestBlock = Pick<DocumentBlockContent, "type" | "text" | "level" | "indent" | "checked" | "language" | "rows"> & { id: string };
export type ToService =
  | { type: "open"; session: string; document: string }
  | { type: "version"; session: string; seq: number; title: string; blocks: GuestBlock[] }
  | { type: "result"; session: string; writeId: string; seq: number }
  | { type: "result"; session: string; writeId: string; code: string }
  | { type: "close"; session: string };

const session = z.string().regex(/^[0-9a-f]{32}$/);
const fromService = z.discriminatedUnion("type", [
  z.strictObject({
    type: z.literal("write"), session, writeId: z.string().regex(DOCUMENT_SAVE_KEY_PATTERN), editor: z.string().regex(/^[\w-]{1,64}$/),
    tab: z.string().regex(/^[\w-]{14,48}$/), base: z.unknown(), ops: z.unknown(),
  }),
  z.strictObject({ type: z.literal("editors"), session, count: z.number().int().min(0) }),
  z.strictObject({ type: z.literal("closed"), session }),
]);
export type FromService = z.infer<typeof fromService>;

/** Security: these fields and no others go to guests. Who wrote a block, when, and the file of a picture stay here. */
export const guestBlock = ({ id, type, text, level, indent, checked, language, rows }: DocumentBlock): GuestBlock => ({ id, type, text, level, indent, checked, language, rows });

function read(data: unknown, binary: boolean): FromService | null {
  if (binary) return null;
  try {
    const message = fromService.safeParse(JSON.parse(String(data)));
    return message.success ? message.data : null;
  } catch {
    return null;
  }
}

/** Security: the operator sets `origin`. The channel uses TLS, except to a stand-in on this machine. */
function channelUrl(origin: string): string {
  const url = new URL(GUEST_CHANNEL_PATH, origin);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && LOOPBACK.has(url.hostname))) throw new Error("The channel for guests needs https.");
  url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

export interface GuestChannelOptions {
  origin: string;
  /** Read at each connect. Null while there is none. */
  credential(): string | null;
  connected(): void;
  disconnected(): void;
  message(message: FromService): void;
  log?(line: string): void;
  retryMs?: number;
  retryMaxMs?: number;
  heartbeatMs?: number;
}

/** The one connection to the service. It dials between `start` and `stop`, and again after every loss. */
export function createGuestChannel({ retryMs = 1_000, retryMaxMs = 60_000, heartbeatMs = 30_000, ...deps }: GuestChannelOptions) {
  const url = channelUrl(deps.origin);
  let wanted = false, socket: WebSocket | null = null, failures = 0, missed = 0, out = false, unreadable = false;
  let timer: NodeJS.Timeout | undefined;

  const again = () => {
    const wait = Math.min(retryMaxMs, retryMs * 2 ** Math.min(failures, 16));
    failures += 1;
    clearTimeout(timer);
    timer = setTimeout(dial, wait / 2 + Math.random() * (wait / 2));
    timer.unref();
  };

  /** Security: the log never says why, because the error of a file that can't be parsed can quote it. */
  const credentialNow = () => {
    try {
      const credential = deps.credential();
      unreadable = false;
      return credential;
    } catch {
      if (!unreadable) deps.log?.("document guests: the credential for the service could not be read");
      unreadable = true;
      return null;
    }
  };

  function dial(): void {
    const credential = credentialNow();
    if (!credential || !GUEST_CREDENTIAL.test(credential)) return again();
    const mine = new WebSocket(url, GUEST_CHANNEL_PROTOCOL, {
      headers: { authorization: `Bearer ${credential}` }, followRedirects: false, perMessageDeflate: false, maxPayload: MESSAGE_MAX_BYTES, handshakeTimeout: 10_000,
    });
    socket = mine;
    let unread = false, reason = "";
    missed = 0;
    let heartbeat: NodeJS.Timeout | undefined;
    mine.on("open", () => {
      if (socket !== mine) return;
      heartbeat = setInterval(() => {
        if (socket !== mine) return clearInterval(heartbeat);
        if (missed >= MISSED_MAX) return mine.terminate();
        missed += 1;
        mine.ping();
      }, heartbeatMs);
      heartbeat.unref();
      deps.connected();
    });
    mine.on("pong", () => {
      if (socket !== mine) return;
      missed = failures = 0;
      // The connection held for a beat, so what fails after this is a new outage. One that drops sooner is still the old one.
      out = false;
    });
    mine.on("message", (data, binary) => {
      if (socket !== mine) return;
      const message = read(data, binary);
      if (message) {
        failures = 0;
        return deps.message(message);
      }
      if (!unread) deps.log?.("document guests: the service sent a message that this version cannot read");
      unread = true;
    });
    mine.on("error", (error: NodeJS.ErrnoException) => { reason = error.code ?? error.message; });
    mine.on("close", (code) => {
      clearInterval(heartbeat);
      if (socket !== mine) return;
      socket = null;
      if (!out) deps.log?.(`document guests: no connection to the service (${reason || `closed with ${code}`}), trying again`);
      out = true;
      deps.disconnected();
      again();
    });
  }

  return {
    start(): void {
      if (wanted) return;
      wanted = true;
      failures = 0;
      out = false;
      dial();
    },
    stop(): void {
      wanted = false;
      clearTimeout(timer);
      const open = socket;
      socket = null;
      open?.close();
    },
    /** False when there is no connection to send it on. */
    send(message: ToService): boolean {
      if (socket?.readyState !== WebSocket.OPEN) return false;
      if (socket.bufferedAmount > WAITING_MAX_BYTES) {
        socket.terminate();
        return false;
      }
      socket.send(JSON.stringify(message), () => {});
      return true;
    },
    /** The connection is open, and the service answered lately. */
    answers: (): boolean => socket?.readyState === WebSocket.OPEN && missed < QUIET_MISSED,
    /** Nothing waits to be sent on an open connection. */
    clear: (): boolean => socket?.readyState === WebSocket.OPEN && socket.bufferedAmount === 0,
  };
}
