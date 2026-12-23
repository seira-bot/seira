import type { WorkspaceBackupClientState } from "../../shared/workspace-backup-client.js";

/** The storage entry that names the workspace (a server's environment id) this address opened last. */
export const DRAFT_WORKSPACE_KEY = "seira-draft-workspace";

export const DRAFT_KEYS = ["seira-drafts", "seira-draft-attachments", "seira-draft-send-ids", "seira-draft-channel-modes"] as const satisfies readonly (keyof WorkspaceBackupClientState)[];
export type DraftKey = (typeof DRAFT_KEYS)[number];

/** Where a workspace keeps one kind of draft value. Null is a page whose server did not say which one it is. */
export const draftEntry = (key: DraftKey, workspace: string | null): string => (workspace === null ? key : `${key}:${workspace}`);
