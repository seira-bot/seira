import type { WaStatusEvent } from "./whatsapp-wire.ts";

/** Days a phone may stay offline before the number shows a warning. */
export const WHATSAPP_PHONE_OFFLINE_WARN_DAYS = 10;

/** Days after which WhatsApp unlinks a device whose phone has not been online. */
export const WHATSAPP_PHONE_OFFLINE_UNLINK_DAYS = 14;

/**
 * What the person sees for one number. `updating` is set by the server while it installs a newer
 * helper; the child never reports it.
 */
export type WhatsAppNumberState = "linking" | "connected" | "reconnecting" | "signed_out" | "paused" | "updating";

/** The status of one number. */
export interface WhatsAppNumberStatus {
  state: WhatsAppNumberState;
  /** Days the phone has been offline, when it has been offline for at least the warning period. */
  phoneOfflineDays?: number;
  /** Days left before WhatsApp unlinks the number. Set together with `phoneOfflineDays`. */
  unlinkInDays?: number;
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
export function numberStatusFromWire(event: Pick<WaStatusEvent, "state" | "phone_offline_days" | "until">): WhatsAppNumberStatus {
  const state = STATE_OF_WIRE[event.state];
  const status: WhatsAppNumberStatus = { state };
  const days = event.phone_offline_days;
  if (days !== undefined && days >= WHATSAPP_PHONE_OFFLINE_WARN_DAYS && state !== "signed_out" && state !== "linking") {
    status.phoneOfflineDays = days;
    status.unlinkInDays = Math.max(0, WHATSAPP_PHONE_OFFLINE_UNLINK_DAYS - days);
  }
  if (state === "paused" && event.until !== undefined) status.pausedUntil = event.until;
  return status;
}
