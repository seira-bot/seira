// What a clone brought to a server that never took over: it goes at the next start, before anything reads the data, and
// only once the record says that the attempt ended. What stays is what no backup brings: who signs in here, this server's
// own connections and identity, and the record itself.
import { existsSync, readdirSync, readFileSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";

import { writeFileDurably } from "../atomic.ts";
import { undoInterruptedWorkspaceRestore } from "../workspace-backup.ts";
import { keepUsedSetupCodes, SETUP_CODE_FILE } from "../setup-code.ts";
import { excludedBackupRoot, restoredWorkspaceConfig, signInPeoplePath } from "../workspace-backup-policy.ts";
import { CLONE_MOVE_FILE, readCloneRecord, writeCloneRecord } from "./record.ts";

const BACKUPS = ".backups";
const DROPPED = ".backups-dropped";
/** Copies of what the attempt brought, which no backup holds. A database left beside a copy keeps the last chats. */
const COPIES = /^(?:\.backups|doctor-backups|\.?tmp|(?:messages|runtime|workflows|whiteboards|documents)\.db-(?:wal|shm)|config\.json\.(?:bak|unreadable)[.-].*)$/u;
/** This server's own, though a backup carries the old server's: a used setup code must never open this server again. */
const OWN = new Set([SETUP_CODE_FILE, "moved.json", "config.json", "sessions.json.open"]);
/** Made by the disk that holds the data folder. */
const OF_THE_DISK = "lost+found";

const stays = (name: string) => OWN.has(name) || name === OF_THE_DISK || (!COPIES.test(name) && (excludedBackupRoot(name) || signInPeoplePath(name)));

/** What of this server a clone would replace: the names at the top of its data folder. */
export const replacedByClone = (dataDir: string): string[] => readdirSync(dataDir).filter((name) => !stays(name));

/** A restore put the old server's setup codes and move in place of this server's. The copy that the first restore kept
 * holds this server's own. */
function takeBackOwn(dataDir: string): void {
  const copies = readdirSync(join(dataDir, BACKUPS)).filter((name) => name.startsWith("safety-") && existsSync(join(dataDir, BACKUPS, name, "manifest.json"))).map((name) => {
    const { createdAt, originalEntries } = JSON.parse(readFileSync(join(dataDir, BACKUPS, name, "manifest.json"), "utf8")) as { createdAt: string; originalEntries: string[] };
    return { data: join(dataDir, BACKUPS, name, "data"), createdAt, originalEntries };
  });
  const [first] = copies.sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
  if (!first) return;
  const code = join(dataDir, SETUP_CODE_FILE), ownCode = join(first.data, SETUP_CODE_FILE);
  if (existsSync(ownCode)) keepUsedSetupCodes(code, ownCode);
  for (const name of [SETUP_CODE_FILE, "moved.json"]) {
    if (existsSync(join(first.data, name))) renameSync(join(first.data, name), join(dataDir, name));
    else if (!first.originalEntries.includes(name)) rmSync(join(dataDir, name), { force: true });
  }
}

/** Ends a staged clone whose time is over and removes what an ended one brought. True when it removed something. A step
 * that fails leaves the record as it is: this server stays held, and the next start tries again. */
export function cleanUpEndedClone(dataDir: string, { now = Date.now(), log = console.warn }: { now?: number; log?: (line: string) => void } = {}): boolean {
  const path = join(dataDir, CLONE_MOVE_FILE);
  if (!existsSync(path)) return false;
  try {
    let record = readCloneRecord(path, readFileSync(join(dataDir, "environment-id"), "utf8").trim());
    if (!record || record === "unreadable") return false;
    const target = record.target;
    if (target?.state === "staged" && now >= target.expiresAt) {
      record = { ...record, target: { operation: target.operation, source: target.source, target: target.target, state: "expired" } };
      writeCloneRecord(path, record);
    }
    if (record.target?.state !== "expired" || record.target.cleaned) return false;
    // Halfway through a restore this server's own settings lie in its safety copy.
    if (existsSync(join(dataDir, BACKUPS))) undoInterruptedWorkspaceRestore(dataDir);
    // Only the first try finds this server's own files there. A backup made since then holds what the clone brought.
    if (existsSync(join(dataDir, BACKUPS)) && !existsSync(join(dataDir, DROPPED))) {
      takeBackOwn(dataDir);
      // In one step: a copy that outlived a later crash without the first one would be read as this server's own.
      renameSync(join(dataDir, BACKUPS), join(dataDir, DROPPED));
    }
    const config = join(dataDir, "config.json");
    if (existsSync(config)) writeFileDurably(config, JSON.stringify(restoredWorkspaceConfig({}, JSON.parse(readFileSync(config, "utf8"))), null, 2), { mode: 0o600 });
    for (const name of replacedByClone(dataDir)) rmSync(join(dataDir, name), { recursive: true, force: true });
    writeCloneRecord(path, { ...record, target: { ...record.target, cleaned: true } });
    return true;
  } catch (error) {
    log(`clone move: could not remove what an ended clone brought (${error instanceof Error ? error.message : String(error)}); the next start tries again`);
    return false;
  }
}
