/** Full, encrypted workspace snapshots are distinct from additive team copies. */
export interface WorkspaceBackupSummary {
  format: "seira.workspace-backup";
  version: 1;
  id: string;
  createdAt: string;
  appVersion: string;
  files: number;
  directories: number;
  bytes: number;
  bots: number;
  groups: number;
  threads: number;
  messages: number;
  exclusions: string[];
  warnings: string[];
  /** Parts the person chose to leave out of this export (for example "work-folders"). Absent when nothing was left out. */
  leftOut?: string[];
  /** Files that an export with the skip-problems option did not carry, each with its path in the data folder and why.
   * Absent when nothing was skipped. */
  skipped?: WorkspaceBackupSkipped[];
}

/** Why an export left out one file. A protected authentication or runtime path is never skipped: it fails the export. */
export const WORKSPACE_BACKUP_SKIP_REASONS = ["dangling-link", "link-outside", "user-link", "unportable-name", "case-twin", "special-file", "unreadable"] as const;
export type WorkspaceBackupSkipReason = typeof WORKSPACE_BACKUP_SKIP_REASONS[number];
export interface WorkspaceBackupSkipped {
  path: string;
  reason: WorkspaceBackupSkipReason;
}

/** What a restore from another kind of computer (Windows to Linux, say) could not bring: folders and files outside
 * that computer's data folder. */
export interface WorkspaceLeftBehind {
  /** Bots whose working folder stayed there; they now start in their own folder. */
  bots: number;
  /** Up to 20 of those folders and of the files their instructions name, as written there. */
  paths: string[];
}

/** What a restore leaves to do by hand. Fixed kinds and counts only; never a name, address or secret. */
export const NEEDS_ACTION_KINDS = ["routines-on", "webhooks-on", "app-automations-on"] as const;
export type WorkspaceNeedsActionKind = typeof NEEDS_ACTION_KINDS[number];
export interface WorkspaceNeedsAction {
  kind: WorkspaceNeedsActionKind;
  /** How many of that kind were on in the backup. At least 1: a kind with none is not listed. */
  count: number;
}

/** How many routines were on at the old server when a backup was moved in from it. Null when that could not be checked,
 * which is not the same as none. */
export interface WorkspaceOldServerRoutines { on: number | null }

/** Progress of a backup that this server pulls from an old server. A `ready` one goes to preview and restore by its id, like an upload. */
export interface WorkspaceMoveInStatus {
  state: "pulling" | "ready" | "failed";
  received: number;
  /** Null until the old server has answered. */
  total: number | null;
  /** Set only for `failed`. */
  error?: string;
  /** Set with `error` when the full error is only in the server log: the reference of its line. */
  errorRef?: string;
}

export type WorkspaceBackupClientState = Record<string, string>;

export interface WorkspaceBackupPrivateMetadata {
  summary: WorkspaceBackupSummary;
  clientState: WorkspaceBackupClientState;
}
