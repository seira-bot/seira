/** Why a server that has a hand-off key opens no sign-in now. */
export type OwnerHandoffBlock =
  | "off"
  /** The bot box is on and has not been checked yet since the start. */
  | "box_not_checked"
  /** A bot can run outside a box, and the owner has not accepted that it can read the key. */
  | "bots_outside_box"
  /** A bot ran outside a box while this key was here. */
  | "new_key_needed"
  /** The key file names another owner than before, and nobody said that this server changed hands. */
  | "owner_changed"
  /** The server is about to end the previous owner's sign-ins, or could not. */
  | "clearing_previous_owner"
  /** The previous owner's sign-in list is set in the server's environment, which Seira cannot clear. */
  | "sign_in_list_fixed";

export type OwnerHandoffStatus =
  | { key: false }
  | { key: true; /** Tells one key from another; the key cannot be told from it. */ keyId: string; owner: string; address: string; ready: boolean; blocked?: OwnerHandoffBlock; everyBotBoxed: boolean };
