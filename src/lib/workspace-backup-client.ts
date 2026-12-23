import { currentClientStateKeys } from "./legacy-storage";
import { DRAFT_KEYS, DRAFT_WORKSPACE_KEY, draftEntry, type DraftKey } from "./draft-storage";
import { WORKSPACE_BACKUP_CLIENT_KEYS, type WorkspaceBackupClientState } from "../../shared/workspace-backup-client";

export const WORKSPACE_RESTORE_MARKER = "seira-pending-workspace-restore";

/** Where the open workspace keeps this key's value. */
function entryOf(key: (typeof WORKSPACE_BACKUP_CLIENT_KEYS)[number], storage: Pick<Storage, "getItem">): string {
  return (DRAFT_KEYS as readonly string[]).includes(key) ? draftEntry(key as DraftKey, storage.getItem(DRAFT_WORKSPACE_KEY)) : key;
}

/** Drafts leave without their workspace: a backup can be restored into another one. */
export function collectWorkspaceClientState(storage: Pick<Storage, "getItem"> = localStorage): WorkspaceBackupClientState {
  const result: WorkspaceBackupClientState = {};
  for (const key of WORKSPACE_BACKUP_CLIENT_KEYS) {
    const value = storage.getItem(entryOf(key, storage)) ?? storage.getItem(key);
    if (value !== null) result[key] = value;
  }
  return result;
}

/** Replace only allowlisted keys; authentication, unrelated app state and the drafts of other workspaces survive.
 * The next page load takes the restored drafts into the workspace it opens. */
export function applyWorkspaceClientState(value: unknown, storage: Pick<Storage, "getItem" | "setItem" | "removeItem"> = localStorage): void {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid backup browser state");
  const values = currentClientStateKeys(value as Record<string, unknown>);
  const allowed = new Set<string>(WORKSPACE_BACKUP_CLIENT_KEYS);
  if (Object.entries(values).some(([key, entry]) => !allowed.has(key) || typeof entry !== "string")) throw new Error("Invalid backup browser state");
  const entries = new Set(WORKSPACE_BACKUP_CLIENT_KEYS.flatMap((key) => [key, entryOf(key, storage)]));
  const original = Array.from(entries, (entry) => [entry, storage.getItem(entry)] as const);
  try {
    for (const entry of entries) storage.removeItem(entry);
    for (const key of WORKSPACE_BACKUP_CLIENT_KEYS) {
      if (Object.hasOwn(values, key)) storage.setItem(key, values[key] as string);
    }
  } catch (error) {
    for (const entry of entries) storage.removeItem(entry);
    for (const [entry, value] of original) {
      if (value !== null) storage.setItem(entry, value);
    }
    throw error;
  }
}
