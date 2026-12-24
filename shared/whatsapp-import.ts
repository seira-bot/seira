/**
 * Where the import of the older messages of one number is.
 * - `running`: the phone sends them, or was linked a moment ago.
 * - `stopped`: nothing came for a while and the phone did not say that it was finished. A later batch starts it again.
 * - `done`: the phone sent the last batch.
 */
export type WhatsAppImportState = "running" | "stopped" | "done";

/** The import of one number, in counts only: it has no message, no name and no phone number. */
export interface WhatsAppImport {
  /** The id of the number. */
  number: string;
  state: WhatsAppImportState;
  /** Older messages stored so far. */
  messages: number;
  /** Chats that have at least one of them. */
  chats: number;
}
