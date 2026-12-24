import type { WhatsAppNumberStatus } from "../../shared/whatsapp-number-status.ts";
import type { WaEvent, WaRequestCommand, WaStoredCommand } from "../../shared/whatsapp-wire.ts";

/** A command without the request id: the driver makes the id. */
type WithoutId<C> = C extends WaRequestCommand ? Omit<C, "id"> : never;
export type WhatsAppRequest = WithoutId<WaRequestCommand>;

/** Why a request failed before or instead of an answer from the engine. */
export type WhatsAppRequestError =
  | "unavailable"
  | "unknown_number"
  | "not_connected"
  | "not_allowed"
  | "busy"
  | "invalid"
  | "timeout"
  | "child_exited"
  | "shutting_down"
  | "removed"
  | "not_linked"
  | "not_found"
  | "rejected"
  | "rate_limited"
  | "too_large"
  | "failed";

/**
 * The end of one request. `uncertain` is true when the engine may have done the work although no answer
 * came (a timeout, or the process ended). The caller must not send that request again by itself.
 */
export type WhatsAppRequestResult = { ok: true; message?: string } | { ok: false; error: WhatsAppRequestError; uncertain: boolean };

/** How the server answers an event that carries an `eid`. */
export type WhatsAppStoredOutcome = WaStoredCommand["outcome"];

declare const eventTokenBrand: unique symbol;

/**
 * An opaque handle for one event that waits for the server's `stored` answer. The driver makes it for
 * one event, one run of the engine and one registration of the number. Nothing else can answer that event.
 */
export type WhatsAppEventToken = string & { readonly [eventTokenBrand]: true };

type StoredEventType = "msg" | "history" | "newsletter" | "call" | "reaction" | "poll_vote";

/** An event that the server must store before the engine may forget it. `ackToken` is for `acknowledge`. */
export type WhatsAppStoreEvent = Extract<WaEvent, { type: StoredEventType }> & { ackToken: WhatsAppEventToken };

/** Events that the server reads: everything the engine sends except `hello`, `result` and `status`. */
export type WhatsAppDriverEvent = Exclude<WaEvent, { type: "hello" | "result" | "status" | StoredEventType }> | WhatsAppStoreEvent;

/**
 * What happened to an answer. Only `sent` ends the event, and it means that the frame went into the pipe:
 * it does not prove that the engine read it.
 * - `busy`: the pipe is full. The event still waits: answer it again later.
 * - `refused`: this token is not an outstanding event of the running engine (it is old, from another run,
 *   from a number that was removed, or already answered), or the outcome is not valid. Nothing was sent.
 * - `failed`: the pipe broke. The driver stops that run, and the engine sends the event again after the restart.
 */
export type WhatsAppAckResult = "sent" | "busy" | "refused" | "failed";

/**
 * What the rest of the server may ask of a WhatsApp engine. The `seira-wa` supervisor is the first
 * implementation; a second engine plugs in here without a change in the UI.
 *
 * Every method that takes a number refuses a number that is not registered. The one exception is a `logout` request: it
 * signs out a number that was unregistered because the person removed it. The driver never
 * sends the same request twice by itself.
 */
export interface WhatsAppDriver {
  /** Starts the engine. Does nothing when it already runs. */
  start(): void;
  /** Stops the engine and every restart. Resolves when it has ended. */
  stop(): Promise<void>;
  /**
   * Makes a number known to the driver. A number that is new waits for linking (`linking`); a number
   * that was linked before shows `reconnecting` until the engine reports it.
   */
  register(numberId: string, initial?: "linking" | "reconnecting" | "signed_out"): void;
  /** Forgets a number: its requests end with `removed`, its events are dropped, and the engine ends its connection. */
  unregister(numberId: string): void;
  status(numberId: string): WhatsAppNumberStatus | undefined;
  statuses(): ReadonlyMap<string, WhatsAppNumberStatus>;
  /** `sent` gets the id of the request when it goes to the engine, before any answer. An event can name it. */
  request(command: WhatsAppRequest, sent?: (id: string) => void): Promise<WhatsAppRequestResult>;
  /** Answers one event by its `ackToken`. Only the exact outstanding event of the running engine can be answered. */
  acknowledge(token: WhatsAppEventToken, outcome: WhatsAppStoredOutcome): WhatsAppAckResult;
  /**
   * Marks every linked number as updating, or clears the mark. A marked number keeps the mark until it is connected,
   * paused or signed out, so the person does not see "reconnecting" in the middle of an update. The mark changes only
   * what is shown: a number that is still connected can send, and it shows its real status when the mark is cleared.
   */
  setUpdating(updating: boolean): void;
  onEvent(listener: (event: WhatsAppDriverEvent) => void): () => void;
  /** `status` is undefined when the number was unregistered. */
  onStatus(listener: (numberId: string, status: WhatsAppNumberStatus | undefined) => void): () => void;
}
