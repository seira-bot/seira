/** While this is false, no guest edits a document, the server never dials the service, and nothing shows or tells of it. */
export const GUEST_EDITING = false;

/** `text` is exactly as the document has it. `block` is null for the title. */
export interface SecretFinding { block: string | null; text: string }

export interface GuestSessionStatus {
  state: "open" | "ending"; connected: boolean; editors: number;
  /** The owner's change adds what looks like a password or key, or could not be checked (`failed`). It waits until they
   * remove or allow that. */
  held?: { found: SecretFinding[]; more: number; failed: boolean };
}

/** What GET, POST and DELETE /api/documents/:id/guests answer, and POST /api/documents/:id/guests/allow. */
export interface GuestEditing {
  /** Whether a person can turn editing on for this document: it is in a chat with one bot, and the service can be used. */
  offered: boolean;
  /** On a Team Cloud, the bots of a chat that read a guest's text can no longer change documents. Elsewhere they keep their access. */
  team: boolean;
  /** Someone let people edit, and the document is still being checked for passwords and keys. */
  checking: boolean;
  /** Null when no guest can edit and the service has confirmed that. */
  status: GuestSessionStatus | null;
}

/** The `code` of a refusal. With `secrets` come `found` and `more`. */
export type GuestRefusal = "unavailable" | "document_not_found" | "guest_limit" | "document_changed" | "cancelled" | "check_failed" | "secrets"
  /** Editing is off, but that could not be saved. */
  | "stop_unsaved";

/** The line a private key starts with. */
export const startsPrivateKey = (text: string): boolean => /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY/.test(text);
