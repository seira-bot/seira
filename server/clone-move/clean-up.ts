// What a clone brought to a server that never took over: it goes at the next start, before anything reads the data, and
// only once the record says that the attempt ended. What stays is what no backup brings: who signs in here, this server's
// own connections and identity, and the record itself.
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";

import { writeFileDurably } from "../atomic.ts";
import { excludedBackupRoot, restoredWorkspaceConfig, signInPeoplePath } from "../workspace-backup-policy.ts";
import { CLONE_MOVE_FILE, readCloneRecord, writeCloneRecord } from "./record.ts";

/** Copies of what the attempt brought, which no backup holds. */
const COPIES = new Set([".backups", "doctor-backups", "tmp", ".tmp"]);
const SPARE_CONFIG = /^config\.json\.(?:bak|unreadable)[.-]/u;
/** This server's own, though a backup carries the old server's: a used setup code must never open this server again. */
const OWN = new Set(["setup-code.json", "moved.json", "config.json", "sessions.json.open"]);

const stays = (name: string) => OWN.has(name) || (!COPIES.has(name) && !SPARE_CONFIG.test(name) && (excludedBackupRoot(name) || signInPeoplePath(name)));

/** What of this server a clone would replace: the names at the top of its data folder. */
export const replacedByClone = (dataDir: string): string[] => readdirSync(dataDir).filter((name) => !stays(name) && !COPIES.has(name));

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
    const config = join(dataDir, "config.json");
    if (existsSync(config)) writeFileDurably(config, JSON.stringify(restoredWorkspaceConfig({}, JSON.parse(readFileSync(config, "utf8"))), null, 2), { mode: 0o600 });
    for (const name of readdirSync(dataDir)) if (!stays(name)) rmSync(join(dataDir, name), { recursive: true, force: true });
    writeCloneRecord(path, { ...record, target: { ...record.target, cleaned: true } });
    return true;
  } catch (error) {
    log(`clone move: could not remove what an ended clone brought (${error instanceof Error ? error.message : String(error)}); the next start tries again`);
    return false;
  }
}
