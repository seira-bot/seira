/** Why a server that has a hand-off key opens no sign-in now. */
export type OwnerHandoffBlock =
  | "off"
  /** The bot box is on and has not been checked yet since the start. */
  | "box_not_checked"
  /** A bot can run outside a box, and the owner has not accepted that it can read the key. */
  | "bots_outside_box"
  /** A bot ran outside a box while this key was here. */
  | "new_key_needed";

export type OwnerHandoffStatus =
  | { key: false }
  | { key: true; owner: string; address: string; ready: boolean; blocked?: OwnerHandoffBlock; everyBotBoxed: boolean };
