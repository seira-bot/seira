import type { WaStatusEvent } from "./whatsapp-wire.ts";

/**
 * What the person sees for one number. `updating` is set by the server while it installs a newer
 * helper; the child never reports it.
 */
export type WhatsAppNumberState = "linking" | "connected" | "reconnecting" | "signed_out" | "paused" | "updating";

/** The status of one number. */
export interface WhatsAppNumberStatus {
  state: WhatsAppNumberState;
  /** When a pause from WhatsApp ends, in milliseconds since the Unix epoch, when known. */
  pausedUntil?: number;
}

const STATE_OF_WIRE: Record<WaStatusEvent["state"], WhatsAppNumberState> = {
  pairing: "linking",
  connecting: "reconnecting",
  connected: "connected",
  disconnected: "reconnecting",
  logged_out: "signed_out",
  paused: "paused",
};

/** Maps one `status` event of the child to the status of a number. */
export function numberStatusFromWire(event: Pick<WaStatusEvent, "state" | "until">): WhatsAppNumberStatus {
  const state = STATE_OF_WIRE[event.state];
  const status: WhatsAppNumberStatus = { state };
  if (state === "paused" && event.until !== undefined) status.pausedUntil = event.until;
  return status;
}
