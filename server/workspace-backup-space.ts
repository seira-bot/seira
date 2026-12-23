import { statfsSync, statSync } from "node:fs";
import { join } from "node:path";
import { PublicError } from "./public-error.ts";
import { omittedFromWorkspaceBackup } from "./workspace-backup-policy.ts";
import { partSizes, type BackupPart } from "./workspace-backup-parts.ts";
import { WORKSPACE_BACKUP_SKIP_REASONS, type WorkspaceBackupSkipped, type WorkspaceBackupSkipReason } from "../shared/workspace-backup.ts";

export type FreeSpace = (path: string) => { bavail: number | bigint; bsize: number | bigint };

const MARGIN_BYTES = 64 * 1024 ** 2;

/** Bytes of regular files under a folder; links, unreadable entries, the backup folder and dependency folders are left out.
 * Parts named in `leaveOut` are not counted. */
export function dataBytes(root: string, leaveOut: readonly BackupPart[] = []): number {
  return Object.values(partSizes(root, leaveOut, omittedFromWorkspaceBackup)).reduce((total, bytes) => total + bytes, 0);
}

/** The encrypted archive holds the data once, and the short copies of the databases (made with the native backup call) once more. */
export function backupSpaceNeeded(bytes: number, databaseBytes = 0): number {
  return bytes + databaseBytes + MARGIN_BYTES;
}

/** Bytes of the named database files under a folder; a missing one counts as nothing. */
export function databaseBytes(root: string, names: readonly string[]): number {
  let total = 0;
  for (const name of names) { try { total += statSync(join(root, name)).size; } catch { /* not there */ } }
  return total;
}

export function sizeText(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  return `${Math.max(1, Math.round(bytes / 1024 ** 2))} MB`;
}

/** Throws before any copy when the disk holding `directory` is too full; a failed disk query lets the backup go on. */
export function assertBackupSpace(directory: string, dataRoot: string, statfs: FreeSpace = statfsSync, leaveOut: readonly BackupPart[] = [], databases: readonly string[] = []): void {
  let free: number;
  try {
    const stats = statfs(directory);
    free = Number(stats.bavail) * Number(stats.bsize);
  } catch { return; }
  if (!Number.isFinite(free)) return;
  // SQLite can include pages from the write-ahead log in both the snapshot and the archive.
  const pending = databaseBytes(dataRoot, databases.map((name) => `${name}-wal`));
  const needed = backupSpaceNeeded(dataBytes(dataRoot, leaveOut) + pending, databaseBytes(dataRoot, databases) + pending);
  if (free >= needed) return;
  throw new Error(`This backup needs about ${sizeText(needed)} of free disk space, and ${sizeText(free)} is free. Free some space and try again.`);
}

/** What a decrypted payload still needs next to it: its tar, and after the payload is removed, the tar and the files from it. */
export function unpackSpaceNeeded(payloadBytes: number, tarBytes: number): number {
  return Math.max(tarBytes, tarBytes * 2 - payloadBytes);
}

/** Throws before a backup is unpacked when the disk cannot hold what comes out of it. A failed disk query lets the restore go on. */
export function assertRestoreSpace(directory: string, bytes: number, statfs: FreeSpace = statfsSync): void {
  let free: number;
  try {
    const stats = statfs(directory);
    free = Number(stats.bavail) * Number(stats.bsize);
  } catch { return; }
  const needed = bytes + MARGIN_BYTES;
  if (!Number.isFinite(free) || free >= needed) return;
  throw new PublicError(`Opening this backup needs about ${sizeText(needed)} of free disk space, and ${sizeText(free)} is free. Free some space and try again.`, 507);
}

const MAX_LISTED = 20;

export function backupProblemsError(problems: string[]): Error {
  const shown = problems.slice(0, MAX_LISTED);
  const rest = problems.length - shown.length;
  const head = problems.length === 1 ? "1 item cannot be backed up. Fix it and try again:" : `${problems.length} items cannot be backed up. Fix them and try again:`;
  return new Error([head, ...shown.map((problem) => `- ${problem}`), ...(rest > 0 ? [`- and ${rest} more`] : [])].join("\n"));
}

export type BackupProblem = { path: string; reason: WorkspaceBackupSkipReason | "protected-path"; message: string };

/** The files an export leaves out. Throws for every problem, or, when the person chose to skip problems, for each protected path:
 * an authentication or runtime path is a safety rule, never a choice. */
export function settleBackupProblems(problems: readonly BackupProblem[], skipProblems: boolean): WorkspaceBackupSkipped[] {
  const blocking = skipProblems ? problems.filter((problem) => problem.reason === "protected-path") : problems;
  if (blocking.length) {
    const error = backupProblemsError(blocking.map((problem) => problem.message));
    throw blocking.some((problem) => problem.reason === "protected-path") ? error : Object.assign(error, { onlySkippable: true });
  }
  return problems.flatMap(({ path, reason }) => (reason === "protected-path" ? [] : [{ path, reason }]));
}

/** An export stopped only for files that `skipProblems` leaves out. */
export const onlySkippable = (error: unknown): boolean => Object(error).onlySkippable === true;

export function skippedNote(skipped: readonly WorkspaceBackupSkipped[]): string {
  return `${skipped.length} file(s) that could not be backed up were skipped by choice. They are not in this backup, and restoring does not bring them back.`;
}

export function validSkippedList(value: unknown, limit: number): boolean {
  return Array.isArray(value) && value.length <= limit && value.every((item) => typeof item === "object" && item !== null && !Array.isArray(item) &&
    Object.keys(item).every((key) => key === "path" || key === "reason") && typeof item.path === "string" && item.path.length > 0 &&
    item.path.length <= 4096 && !item.path.includes("\0") && (WORKSPACE_BACKUP_SKIP_REASONS as readonly unknown[]).includes(item.reason));
}
