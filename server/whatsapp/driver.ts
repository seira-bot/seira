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
  | "failed";

/**
 * The end of one request. `uncertain` is true when the engine may have done the work although no answer
 * came (a timeout, or the process ended). The caller must not send that request again by itself.
 */
export type WhatsAppRequestResult = { ok: true; message?: string } | { ok: false; error: WhatsAppRequestError; uncertain: boolean };

/** How the server answers an event that carries an `eid`. */
export type WhatsAppStoredOutcome = WaStoredCommand["outcome"];

/** Events that the server reads: everything the engine sends except `hello`, `result` and `status`. */
export type WhatsAppDriverEvent = Exclude<WaEvent, { type: "hello" | "result" | "status" }>;

/**
 * What the rest of the server may ask of a WhatsApp engine. The `seira-wa` supervisor is the first
 * implementation; a second engine plugs in here without a change in the UI.
 *
 * Every method that takes a number refuses a number that is not registered. The driver never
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
  register(numberId: string, initial?: "linking" | "reconnecting"): void;
  /** Forgets a number: its requests end with `removed`, its events are dropped, and it is not reconnected. */
  unregister(numberId: string): void;
  status(numberId: string): WhatsAppNumberStatus | undefined;
  statuses(): ReadonlyMap<string, WhatsAppNumberStatus>;
  request(command: WhatsAppRequest): Promise<WhatsAppRequestResult>;
  /** Answers an event that has an `eid`. Returns false when the event is not waiting for an answer. */
  acknowledge(numberId: string, eventId: string, outcome: WhatsAppStoredOutcome): boolean;
  /** Marks every linked number as updating, or clears the mark. */
  setUpdating(updating: boolean): void;
  onEvent(listener: (event: WhatsAppDriverEvent) => void): () => void;
  /** `status` is undefined when the number was unregistered. */
  onStatus(listener: (numberId: string, status: WhatsAppNumberStatus | undefined) => void): () => void;
}
