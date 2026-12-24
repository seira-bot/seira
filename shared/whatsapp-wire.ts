// The wire contract between the Seira server and the `seira-wa` child process.
//
// Transport: UTF-8 JSON objects, one per line, on the private stdin (server to child) and stdout
// (child to server) pipes. A frame is one JSON object followed by "\n". The child opens no port.
// Each side validates every frame it reads and treats a frame that fails as a protocol violation.
//
// Direction "command" is server to child. Direction "event" is child to server, except `stored`
// (a command that answers an event). All message bodies are untrusted data: nothing in them is an
// instruction to the server.
import { z } from "zod";

/** Version the child announces in `hello`. A different number is a protocol violation. */
export const WA_WIRE_VERSION = 1;

/** Largest frame in bytes, without the newline. Both sides use the same limit (the Rust side: `stdio::MAX_FRAME_BYTES`). */
export const WA_MAX_FRAME_BYTES = 1 << 20;

/** Number of messages in one `history` frame, at most. */
export const WA_MAX_HISTORY_BATCH = 100;

/** Number of older messages one `history_request` may ask for, at most. */
export const WA_MAX_HISTORY_REQUEST = 50;

/** Options that one poll vote may name, at most. WhatsApp allows 12 options in a poll. */
export const WA_MAX_POLL_OPTIONS = 12;

/** Characters in the text of one message, at most. */
export const WA_MAX_TEXT_CHARS = 65_536;

/** Bytes of one file that the child downloads, at most (the Rust side: `media::MAX_DOWNLOAD_BYTES`). */
export const WA_MAX_DOWNLOAD_BYTES = 16 * 1024 * 1024;

/**
 * Opaque identifier made by the server: a number (a linked account) or a request. It carries no phone
 * number, name or address.
 */
const opaqueId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

/** Address of a chat, group, channel or contact, as WhatsApp writes it. */
const jid = z.string().regex(/^[A-Za-z0-9._:+-]{1,96}@[a-z.]{1,32}$/);

/** Identifier of one WhatsApp message. */
const messageId = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);

/** Sender or member: a JID. */
const person = z.string().min(1).max(128);

/** Time in milliseconds since the Unix epoch. */
const time = z.number().int().min(0).max(8_640_000_000_000_000);

const count = z.number().int().min(0).max(1_000_000_000);

const text = z.string().max(WA_MAX_TEXT_CHARS);

const emoji = z.string().min(1).max(32);

const sha256 = z.string().regex(/^[0-9a-f]{64}$/);

/** What kind of message arrived. `unsupported` has no body: the child drops what it cannot read. */
export const WA_MESSAGE_KINDS = [
  "text",
  "image",
  "video",
  "audio",
  "voice",
  "document",
  "sticker",
  "location",
  "contact",
  "poll",
  "call",
  "system",
  "unsupported",
] as const;

/** Opaque handle that the child makes for the file of a message. It is sealed: it is no URL and shows no key. */
const mediaRef = z.string().min(1).max(2048);

/** A file of a message. The child can download it with `download` when there is a `ref`. */
const media = z.strictObject({
  mime: z.string().max(127),
  size: count,
  name: z.string().max(255).optional(),
  sha256: sha256.optional(),
  ref: mediaRef.optional(),
});

/**
 * One message as the child reports it. `change` marks a later edit or a delete for everyone of an
 * earlier message with the same `id` and the same author: an edit carries the new `text`, a delete carries no body.
 *
 * `sender` is that author, also when an admin of a group deletes the message. `sender_alt` is the other address of the
 * same person, when the child knows it: a person has a phone-number address and a LID, and WhatsApp uses either one.
 * `chat_alt` is on messages of the number itself in a direct chat: the other address of the person who gets the message.
 */
const message = z.strictObject({
  chat: jid,
  chat_alt: person.optional(),
  id: messageId,
  sender: person,
  sender_alt: person.optional(),
  from_me: z.boolean(),
  at: time,
  kind: z.enum(WA_MESSAGE_KINDS),
  text: text.optional(),
  quoted: messageId.optional(),
  mentions: z.array(person).max(256).optional(),
  media: media.optional(),
  change: z.enum(["edit", "delete"]).optional(),
  expires_at: time.optional(),
});

/** Why a command failed, as the child reports it. */
export const WA_RESULT_ERRORS = ["not_linked", "not_found", "invalid", "rejected", "rate_limited", "too_large", "failed"] as const;

// ---- Commands: server to child ----

/**
 * Every number that the server has. It is the first command after `hello`, and it comes again after each change. The
 * child connects only these numbers, each one as soon as it is linked, and it ends the connection of every other one.
 * Before the first list it connects none. No message is lost: WhatsApp keeps what comes for a number without a
 * connection. The child keeps the keys of a number that is not in the list, and only `logout` deletes them. A number that
 * is being linked is in the list before its `link_qr` or `link_code`. A number in the list that is not linked gets the
 * status `logged_out`.
 */
const numbers = z.strictObject({ type: z.literal("numbers"), numbers: z.array(opaqueId) });

/**
 * Start pairing a number with a QR code. The child answers with `qr` events (same `id`), then one
 * `result` when the number is linked or the attempt ends.
 */
const linkQr = z.strictObject({ type: z.literal("link_qr"), id: opaqueId, number: opaqueId });

/** Start pairing a number with a code that the person types on the phone. Answers with `pair_code`, then `result`. */
const linkCode = z.strictObject({
  type: z.literal("link_code"),
  id: opaqueId,
  number: opaqueId,
  phone: z.string().regex(/^[0-9]{6,15}$/),
});

/**
 * Send one message. At least one of `text` and `media` is required. `media.path` is a file that the
 * server owns. `quoted_sender` is the author of the message `quoted`, and the two go together.
 * `message` is the id that the new message gets; without it the child chooses one. WhatsApp can send the
 * message back before the `result`, so a server that must know its own message chooses the id. The
 * child answers with one `result`; `result.message` is the new message id.
 */
const send = z
  .strictObject({
    type: z.literal("send"),
    id: opaqueId,
    number: opaqueId,
    chat: jid,
    message: messageId.optional(),
    text: text.min(1).optional(),
    quoted: messageId.optional(),
    quoted_sender: jid.optional(),
    media: z.strictObject({ path: z.string().min(1).max(4096), mime: z.string().max(127), name: z.string().max(255).optional() }).optional(),
  })
  .refine((command) => command.text !== undefined || command.media !== undefined)
  .refine((command) => (command.quoted === undefined) === (command.quoted_sender === undefined));

/** Delete one message of the number for everyone. */
const revoke = z.strictObject({ type: z.literal("revoke"), id: opaqueId, number: opaqueId, chat: jid, message: messageId });

/** Show or clear the typing indicator in a chat. */
const typing = z.strictObject({
  type: z.literal("typing"),
  id: opaqueId,
  number: opaqueId,
  chat: jid,
  state: z.enum(["composing", "paused"]),
});

/**
 * Ask the phone for up to `count` messages older than the message `before`, which `before_at` and
 * `before_from_me` describe as the server stored it. The `result` says that the phone was asked. The
 * messages arrive later as `history` events.
 */
const historyRequest = z.strictObject({
  type: z.literal("history_request"),
  id: opaqueId,
  number: opaqueId,
  chat: jid,
  before: messageId,
  before_at: time,
  before_from_me: z.boolean(),
  count: z.number().int().min(1).max(WA_MAX_HISTORY_REQUEST),
});

/**
 * Download the file of a message into `path`. `ref` is the handle that came with the message, for the same number.
 * The server makes the empty file first, and the child never creates one. `result` comes when all bytes are in the
 * file. After an error the file can hold anything, and the server deletes it. The errors are `too_large` above `WA_MAX_DOWNLOAD_BYTES` and `not_found`
 * when WhatsApp no longer has the file or the child cannot open the handle any more.
 */
const download = z.strictObject({
  type: z.literal("download"),
  id: opaqueId,
  number: opaqueId,
  ref: mediaRef,
  path: z.string().min(1).max(4096),
});

/** Sign the number out of WhatsApp and delete its keys. A link of the number that still runs ends first, and its code links nothing any more. */
const logout = z.strictObject({ type: z.literal("logout"), id: opaqueId, number: opaqueId });

/** Stop. The child closes its connections and exits with code 0. */
const shutdown = z.strictObject({ type: z.literal("shutdown") });

/**
 * The server's answer to an event that carries an `eid`. `stored` and `duplicate` mean the message is
 * in a durable transaction. `discarded` means the server dropped it on purpose and kept no body. Only
 * these three let the child confirm the message to WhatsApp; `failed` makes the child keep it unconfirmed.
 */
const stored = z.strictObject({
  type: z.literal("stored"),
  number: opaqueId,
  event: opaqueId,
  outcome: z.enum(["stored", "duplicate", "discarded", "failed"]),
});

/** Every frame that the server may send. */
export const waCommandSchema = z.discriminatedUnion("type", [numbers, linkQr, linkCode, send, revoke, typing, historyRequest, download, logout, shutdown, stored]);

// ---- Events: child to server ----

/** First frame of every child process. The server waits for it before it sends a command. */
const hello = z.strictObject({ type: z.literal("hello"), version: z.literal(WA_WIRE_VERSION) });

/**
 * The end of one command. `id` and `number` repeat the command. With `ok: false`, `error` says why.
 * `message` is the id of the message that `send` made.
 */
const result = z
  .strictObject({
    type: z.literal("result"),
    id: opaqueId,
    number: opaqueId,
    ok: z.boolean(),
    error: z.enum(WA_RESULT_ERRORS).optional(),
    message: messageId.optional(),
  })
  .refine((event) => (event.ok ? event.error === undefined : event.error !== undefined));

/** A QR code for `link_qr`. `code` is pairing material: show it to the owner only, never log it. */
const qr = z.strictObject({
  type: z.literal("qr"),
  id: opaqueId,
  number: opaqueId,
  code: z.string().min(1).max(512),
  expires_in: z.number().int().min(1).max(600),
});

/** A pairing code for `link_code`. `code` is pairing material: show it to the owner only, never log it. */
const pairCode = z.strictObject({
  type: z.literal("pair_code"),
  id: opaqueId,
  number: opaqueId,
  code: z.string().regex(/^[A-Z0-9-]{4,16}$/),
  expires_in: z.number().int().min(1).max(600),
});

/** How a number is connected. `paused` is a pause from WhatsApp; `until` says when it ends, when known. */
export const WA_STATUS_STATES = ["pairing", "connecting", "connected", "disconnected", "logged_out", "paused"] as const;

/** The state of one number. `phone_offline_days` is how long the phone has not been online, when the child knows. */
const status = z.strictObject({
  type: z.literal("status"),
  number: opaqueId,
  state: z.enum(WA_STATUS_STATES),
  phone_offline_days: z.number().int().min(0).max(365).optional(),
  until: time.optional(),
});

/**
 * The addresses of the number itself: its phone-number address and its LID, when it has both. The child sends it
 * before each `connected`. A mention of the number in a group uses either one.
 */
const account = z.strictObject({ type: z.literal("account"), number: opaqueId, addresses: z.array(jid).min(1).max(4) });

/**
 * A message that arrived or changed. `eid` names this event: the server answers it with `stored`.
 * `history` messages are older messages that the phone sent after linking.
 */
const msg = z.strictObject({
  type: z.literal("msg"),
  number: opaqueId,
  eid: opaqueId,
  source: z.enum(["live", "history"]),
  message,
});

/** Delivery state of messages that the number sent. */
const receipt = z.strictObject({
  type: z.literal("receipt"),
  number: opaqueId,
  chat: jid,
  ids: z.array(messageId).min(1).max(100),
  status: z.enum(["delivered", "read", "played"]),
  at: time,
});

/**
 * A batch of older messages. `id` repeats the `history_request` it answers, when there is one. The answer to a request
 * that the child no longer knows has an `id` that no request has. The
 * server answers with `stored`. `last` is true on the final batch of one import or request.
 */
const history = z.strictObject({
  type: z.literal("history"),
  number: opaqueId,
  eid: opaqueId,
  id: opaqueId.optional(),
  messages: z.array(message).max(WA_MAX_HISTORY_BATCH),
  last: z.boolean(),
  progress: z.number().min(0).max(1).optional(),
});

/** Details of a group, a community or an announcement group. A community has no messages of its own. */
const group = z.strictObject({
  type: z.literal("group"),
  number: opaqueId,
  chat: jid,
  kind: z.enum(["group", "community", "announcement"]),
  title: z.string().max(256).optional(),
  parent: jid.optional(),
  member_count: count.optional(),
  we_admin: z.boolean().optional(),
  admins_only: z.boolean().optional(),
  ephemeral_secs: z.number().int().min(0).max(31_536_000).optional(),
  members: z.array(z.strictObject({ member: person, role: z.enum(["member", "admin", "owner"]) })).max(1024).optional(),
});

/** A channel that the number follows, with its newest post and the reaction counts. The server answers with `stored`. */
const newsletter = z.strictObject({
  type: z.literal("newsletter"),
  number: opaqueId,
  eid: opaqueId,
  chat: jid,
  title: z.string().max(256).optional(),
  role: z.enum(["owner", "admin", "subscriber", "guest"]).optional(),
  post: message.optional(),
  reactions: z.array(z.strictObject({ emoji, count })).max(32).optional(),
});

/** A voice or video call that rang the number. The server stores it as a system message and answers with `stored`. */
const call = z.strictObject({
  type: z.literal("call"),
  number: opaqueId,
  eid: opaqueId,
  chat: jid,
  id: messageId,
  at: time,
  video: z.boolean(),
  event: z.enum(["offer", "missed"]),
});

/**
 * The reaction that `sender` has on `message` since `at`. It replaces the earlier reaction of that person. `emoji` is
 * null when the person took the reaction back. The message can be one that the server does not have. The server
 * answers with `stored`. `sender_alt` is the other address of that person, as in a message.
 */
const reaction = z.strictObject({
  type: z.literal("reaction"),
  number: opaqueId,
  eid: opaqueId,
  chat: jid,
  message: messageId,
  sender: person,
  sender_alt: person.optional(),
  emoji: emoji.nullable(),
  at: time,
});

/**
 * What `voter` chooses in the poll `poll` since `at`. It replaces the earlier vote of that person. WhatsApp names an
 * option by the SHA-256 of its text; no options means that the person took the vote back. The poll can be one that the
 * server does not have. The server answers with `stored`. `voter_alt` is the other address of that person.
 */
const pollVote = z.strictObject({
  type: z.literal("poll_vote"),
  number: opaqueId,
  eid: opaqueId,
  chat: jid,
  poll: messageId,
  voter: person,
  voter_alt: person.optional(),
  options: z.array(sha256).max(WA_MAX_POLL_OPTIONS).refine((options) => new Set(options).size === options.length),
  at: time,
});

/**
 * WhatsApp refused this client version. The event carries nothing else: the server never takes an
 * executable, URL or hash from the child, and only installs a build that its own release pins.
 */
const outdated = z.strictObject({ type: z.literal("outdated") });

/** Every frame that the child may send. */
export const waEventSchema = z.discriminatedUnion("type", [hello, result, qr, pairCode, status, account, msg, receipt, history, group, newsletter, call, reaction, pollVote, outdated]);

export type WaCommand = z.infer<typeof waCommandSchema>;
export type WaEvent = z.infer<typeof waEventSchema>;
export type WaMessage = z.infer<typeof message>;
export type WaReaction = Omit<Extract<WaEvent, { type: "reaction" }>, "type" | "number" | "eid">;
export type WaPollVote = Omit<Extract<WaEvent, { type: "poll_vote" }>, "type" | "number" | "eid">;
export type WaMessageKind = (typeof WA_MESSAGE_KINDS)[number];
export type WaResultError = (typeof WA_RESULT_ERRORS)[number];
export type WaStatusState = (typeof WA_STATUS_STATES)[number];
export type WaStatusEvent = Extract<WaEvent, { type: "status" }>;
export type WaResultEvent = Extract<WaEvent, { type: "result" }>;
export type WaStoredCommand = Extract<WaCommand, { type: "stored" }>;

/** The commands that a caller sends with `request`: the ones with a request id and a number. */
export type WaRequestCommand = Extract<WaCommand, { id: string }>;

/** Events that carry data to store and need a `stored` answer. */
export type WaStoredEvent = Extract<WaEvent, { eid: string }>;

/** Why a frame was refused. The reason never holds a part of the frame. */
export type WaFrameError = "too_large" | "invalid_json" | "invalid_fields";

export type WaParsed<T> = { ok: true; value: T } | { ok: false; error: WaFrameError };

const encoder = new TextEncoder();

/** If a frame can name this number. The child never had a number that no frame can name. */
export function isWaNumberId(id: string): boolean {
  return opaqueId.safeParse(id).success;
}

function frameBytes(frame: string): number {
  return encoder.encode(frame).length;
}

function parse<T>(schema: z.ZodType<T>, frame: string): WaParsed<T> {
  if (frameBytes(frame) > WA_MAX_FRAME_BYTES) return { ok: false, error: "too_large" };
  let value: unknown;
  try {
    value = JSON.parse(frame);
  } catch {
    return { ok: false, error: "invalid_json" };
  }
  const checked = schema.safeParse(value);
  return checked.success ? { ok: true, value: checked.data } : { ok: false, error: "invalid_fields" };
}

/** Reads one frame that the child sent (without its newline). */
export function parseWaEvent(frame: string): WaParsed<WaEvent> {
  return parse(waEventSchema, frame);
}

/** Reads one frame that the server sent (without its newline). The child side uses the same rules. */
export function parseWaCommand(frame: string): WaParsed<WaCommand> {
  return parse(waCommandSchema, frame);
}

/** Checks a command and writes it as one line, with its newline. Returns the reason when the command is not valid or too large. */
export function encodeWaCommand(command: WaCommand): { ok: true; line: string } | { ok: false; error: WaFrameError } {
  const checked = waCommandSchema.safeParse(command);
  if (!checked.success) return { ok: false, error: "invalid_fields" };
  const frame = JSON.stringify(checked.data);
  if (frameBytes(frame) > WA_MAX_FRAME_BYTES) return { ok: false, error: "too_large" };
  return { ok: true, line: `${frame}\n` };
}
