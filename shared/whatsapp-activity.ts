/** The most lines that the server gives of one number. */
export const WHATSAPP_ACTIVITY_LIMIT = 100;

/** What a bot did with a number, and when. It has ids of bots only: no chat, no words and no phone number. */
export type WhatsAppActivityLine =
  /** For `unsent`, `bot` wrote the message, and the person took it back. */
  | { at: number; event: "sent" | "unsent"; bot: string }
  | { at: number; event: "handoff"; bot: string; to: string };
