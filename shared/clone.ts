import type { WorkspaceNeedsAction } from "./workspace-backup.ts";

/** How far the copy of the data is. `total` is null until the export is there. */
export interface CloneCopyView { step: "export" | "send" | "install" | "start"; sent: number; total: number | null }

/** A clone of this server to another one, as its old server tells it. */
export interface CloneSourceView {
  operation: string;
  state: "reserved" | "cancelled" | "frozen" | "resuming" | "resumed";
  address: string | null;
  /** What the new server says of itself; `unreachable` when it doesn't answer. Null once nothing depends on it. */
  target: string | null;
  /** The owner asked for the undo, and it hasn't reached its end. */
  undoing?: true;
  /** The new server said that it works in this one's place. It stays so when that server is silent later. */
  committed?: true;
  /** Why the last step didn't reach its end, in a sentence. */
  problem?: string;
  /** Files are in the way that the clone can go on without, when the owner says so. */
  canLeaveOut?: true;
  /** What this server must finish before it can stop. */
  waitsFor: string[];
  /** How far the copy of the data is, while this server stands still for it. */
  copy: CloneCopyView | null;
  /** What a person must see to on the new server, as counts, once the data is there. */
  needs: WorkspaceNeedsAction[];
}

/** Whether this sign-in may stop this server and start it again: it needs a passkey sign-in from a moment ago, with a
 * passkey that has been here for a while. */
export type ClonePasskey = "ready" | "sign-in" | "new";

export interface CloneStatus { clone: CloneSourceView | null; passkey: ClonePasskey }
