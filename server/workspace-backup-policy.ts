import { readlinkSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { parseStoredConfig } from "./config.ts";
import { inSecretFolder } from "./secret-folder.ts";

// Connection sections stay on the destination whole: a restored URL must never redirect an API key kept from that device.
const PORTABLE_CONFIG_KEYS = [
  "profile", "language", "budgets", "billing", "rooms", "threads",
  "localVm", "features", "browserProfiles",
] as const;

export function portableWorkspaceConfig(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid workspace configuration in backup.");
  const config = parseStoredConfig(value as Parameters<typeof parseStoredConfig>[0]);
  return Object.fromEntries(PORTABLE_CONFIG_KEYS.filter((key) => config[key] !== undefined).map((key) => [key, config[key]]));
}

// Computer sharing opens routes and a desktop connector here: a restore never turns it on or off.
const DESTINATION_FEATURES = ["sharedComputers"] as const;

export function restoredWorkspaceConfig(portable: unknown, destination: unknown): Record<string, unknown> {
  if (!destination || typeof destination !== "object" || Array.isArray(destination)) throw new Error("Invalid destination workspace configuration; connections were not changed.");
  const merged = { ...destination } as Record<string, unknown>;
  for (const key of PORTABLE_CONFIG_KEYS) delete merged[key];
  const restored = { ...merged, ...portableWorkspaceConfig(portable) };
  const own = (destination as { features?: Record<string, unknown> }).features ?? {};
  const features: Record<string, unknown> = { ...(restored.features as Record<string, unknown> | undefined) };
  for (const key of DESTINATION_FEATURES) {
    delete features[key];
    if (own[key] !== undefined) features[key] = own[key];
  }
  if (Object.keys(features).length) restored.features = features;
  else delete restored.features;
  // Off after a restore, or the conversations it just brought back would go again minutes later.
  if (restored.threads) restored.threads = { ...restored.threads as Record<string, unknown>, cleanupDays: undefined };
  return restored;
}

const WHATSAPP_BACKUP_FILES: ReadonlySet<string> = new Set(["chats.db", "numbers.json", "removals.json"]);

/**
 * Everything in the WhatsApp folder but the chats, who handles each number, and the removals that are not finished. A new
 * file there stays out until it is listed.
 *
 * Out are `session.db` (a copy of a linked device could read and send for that number), `content.key` and
 * `content.key.new` (they open its sealed values), and `media/`, a cache of files that people sent. The handles to
 * download those files again are in the chats, but only the key that stayed behind opens them.
 *
 * So after a restore each number has its chats and its holders, needs a new link, and has no file of its older messages.
 * The whole folder of the destination, with its links, goes to the safety copy.
 */
function whatsAppPathOutsideBackup(path: string): boolean {
  return path.startsWith("wa/") && !WHATSAPP_BACKUP_FILES.has(path.slice("wa/".length));
}

export function excludedWorkspaceAuthPath(path: string): boolean {
  if (whatsAppPathOutsideBackup(path)) return true;
  if (inSecretFolder(path)) return true;
  if (/^command-allowlist\.json(?:$|\.\d+\.[0-9a-f-]+\.tmp$)/.test(path)) return true;
  if (/^mcp-oauth\.json(?:$|\.\d+\.[0-9a-f-]+\.tmp$)/.test(path)) return true;
  // Saved website logins, saved mailboxes, WhatsApp agent keys and the keys sealing them never leave the computer they were saved on, nor does the key sealing webhook secrets.
  if (/^(?:logins\.json\.enc|member-secrets\.json\.enc|logins-key|email\.json\.enc|email-key|webhook-key|whatsapp-agents\.json\.enc|whatsapp-agent-key)(?:$|\.\d+\.[0-9a-f-]+\.tmp$)/.test(path)) return true;
  // A WhatsApp agent's grants stay with the destination: an old backup must never bring back a revoked one.
  if (/^whatsapp-agent-grants(?:\/|$)/.test(path)) return true;
  // Google tokens, account details and bot grants share this folder, so that no file in it can leave or come back in a backup.
  if (/^google-connection(?:\/|$)/.test(path)) return true;
  // A Cloud home's connected-apps installation: its connected accounts belong to it, so a copy would share them.
  if (/^connected-apps-installation\.json(?:$|\.\d+\.[0-9a-f-]+\.tmp$)/.test(path)) return true;
  // This server's own connection to the Estates service: a copy would be a second holder of a credential that rotates.
  if (/^estate-(?:connection|target)\.json(?:$|\.\d+\.[0-9a-f-]+\.tmp$)/.test(path)) return true;
  // Which documents guests can edit now: a restored or copied server starts with editing off.
  if (/^document-guests\.json(?:$|\.\d+\.[0-9a-f-]+\.tmp$)/.test(path)) return true;
  // The owner hand-off's key, owner record and choices: a copy would open this server for whoever holds the backup, and
  // an old one would bring back a key that was replaced.
  if (/^owner-handoff(?:-key)?\.json(?:$|\.\d+\.[0-9a-f-]+\.tmp$)/.test(path)) return true;
  // The Estates this server serves itself: an old backup must never bring back one that was taken down.
  if (/^estates(?:\/|$)/.test(path)) return true;
  // Which of two copies may run after a clone, and this server's key for it: a copy would let both run, or neither.
  if (/^clone-move\.json(?:$|\.\d+\.[0-9a-f-]+\.tmp$)/.test(path)) return true;
  // Who sees which department stays with the destination: an old backup must never widen what a person sees.
  if (/^department-access\.json(?:$|\.\d+\.[0-9a-f-]+\.tmp$)/.test(path)) return true;
  // A Team Cloud's kept rules: a restored Cloud asks the Admin for the ones in force now.
  if (/^team-policy\.json(?:$|\.\d+\.[0-9a-f-]+\.tmp$)/.test(path)) return true;
  // The signed clock record and its init marker (cloud-home.ts) are this computer's own security state: an old backup must never bring an old high-water back.
  if (/^cloud-signed-clock\.(?:json|init)(?:$|\.\d+\.[0-9a-f-]+\.tmp$)/.test(path)) return true;
  // A Team Cloud member's own installation, keys and sign-ins: theirs, never in the team's backup.
  if (/^people-connections(?:\/|$)/.test(path)) return true;
  // The copy of a sessions file that could not be read cleanly (sessions.ts): it holds the sign-in hashes the file held,
  // so it never leaves the computer it was taken on.
  if (/^sessions\.json\.damaged-\d+(?:\.\d+\.[0-9a-f-]+\.tmp)?$/.test(path)) return true;
  // A dated copy of the settings file, and the copy of one that could not be understood: they hold the credentials
  // the settings file holds, so they never leave the computer they were taken on.
  if (/^config\.json\.(?:bak\.\d{8}-\d{6}(?:-\d+)?|unreadable-[0-9a-f]{12})(?:\.\d+\.[0-9a-f-]+\.tmp)?$/.test(path)) return true;
  return /^(?:(?:providers|caddy|chrome-profile|\.agent-browser)(?:\/|$)|workspace-credentials\.json$|external-runtimes\.json$|browser-engine-key$)/.test(path) ||
    /^(?:config\.json|webhooks\.json|workspace-credentials\.json|external-runtimes\.json|browser-engine-key|sessions\.json|tunnel-account\.json)\.\d+(?:\.[0-9a-f-]+)?\.tmp$/.test(path) ||
    /^(?:vm-home|vm-homes\/[^/]+)\/\.browser-profiles(?:\/|$)/.test(path);
}

export function redownloadedOrgLibraryPath(path: string): boolean {
  return /^org-library\/(?:catalog\.json(?:\.[0-9a-f-]{36}\.tmp)?$|blobs(?:\/|$))/.test(path);
}

export function ephemeralWorkspaceTokenPath(path: string): boolean {
  return /^(?:hook-tokens(?:\/|$)|sessions\.json\.open$)/.test(path);
}

/** The passkeys, with the copy of a file that was not valid (passkeys.ts), who holds a place and who was removed
 * (people-limit.ts): an old backup must never bring back a passkey or a person that was removed. Not an excluded auth
 * path: earlier releases put these files in their backups, and those must still restore. */
export function signInPeoplePath(path: string): boolean {
  return /^(?:passkeys\.json(?:\.damaged-\d+)?|sign-in-(?:people|removed)\.json)(?:\.\d+\.[0-9a-f-]+\.tmp)?$/i.test(path);
}

/** Not a consistent snapshot while the engine holds it open (unflushed WAL), and reloadable from its sources. */
export function liveDataEnginePath(path: string): boolean {
  return /^bots\/[^/]+\/(?:data\.duckdb(?:\.wal)?$|data-tmp(?:\/|$))/.test(path);
}

/** Read the link text, never follow it. A link points at the bot's own skill, or at the same-named skill brought in
 * from this computer (imported-skills.ts), which the backup carries. */
export function managedTaskSkillLink(source: string, path: string, roots: string[]): boolean {
  const match = /^task-workspaces\/([^/]+)\/[^/]+\/\.(?:claude|agents|grok)\/skills\/([^/]+)$/.exec(path);
  if (!match) return false;
  let target: string;
  try { target = resolve(dirname(source), readlinkSync(source).replace(/^\\\\\?\\/, "")); } catch { return false; }
  return roots.some((root) => {
    const rel = relative(join(root, "workspaces", match[1], "skills"), target);
    return (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) || relative(join(root, "imported-skills", match[2]), target) === "";
  });
}

export const WAITS_FILE = "waits.json";
const EXCLUDED = new Set([
  ".backups", "tools", "browser", "agent-browser-profiles", "cache", ".cache", "tmp", ".tmp", "dist-native", "tunnel-runtime", "evidence",
  ".seira-server-child", "environment-id", "sessions.json", "tunnel-account.json",
  "team-computers.json",
  // Slack messages a Cloud took from the Admin (team-slack.ts): this machine's own, of no use anywhere else.
  "team-slack-messages.json",
  "seira-server.lease", "box-create-requests.lock", "messages.db-wal", "messages.db-shm",
  "runtime.db-wal", "runtime.db-shm", "workflows.db-wal", "workflows.db-shm", "whiteboards.db-wal", "whiteboards.db-shm", "documents.db-wal", "documents.db-shm",
  "decider-log",
  "cloud-owner.json",
  "sync",
  // "Also use my Claude Code skills": a link to the person's own ~/.claude/skills, made again on each turn.
  "claude-user-skills",
  // The bot box's live sockets and seccomp filter (bot-box/box.ts), made again each time the server starts.
  "box",
  // The processes this machine's servers started (engine-records.ts), stopped by its next start.
  "engine-runs",
  // Copies of the person's files that a subagent group works on. A restored group never goes on.
  "subagent-groups",
  // A Team Cloud's engine homes (engine-homes/layout.ts): CLI login homes, each audience's own transcripts and the held
  // folder, which no admin reads.
  "engine-homes",
  WAITS_FILE,
  // The data folder's format marker (data-format.ts) describes the folder it is in. Carried into a server older than the
  // one that wrote it, it would stop that server on every start; the destination keeps its own.
  "data-format.json",
  // The doctor's copies of what it repaired, and the version it last ran for (doctor/backup.ts, doctor/start.ts): this
  // folder's own history, and copies of files a backup already holds.
  "doctor-backups", "doctor-state.json",
]);

export function excludedBackupRoot(name: string): boolean {
  return EXCLUDED.has(name) || excludedWorkspaceAuthPath(name) || name.startsWith("seira-server.lease.") || name.startsWith("box-create-requests.lock.") || /^perm-[A-Za-z0-9_-]+\.sock$/.test(name);
}

export function omittedFromWorkspaceBackup(path: string): boolean {
  return excludedBackupRoot(path.split("/")[0]) || excludedWorkspaceAuthPath(path) || ephemeralWorkspaceTokenPath(path) || signInPeoplePath(path) || redownloadedOrgLibraryPath(path) || liveDataEnginePath(path);
}
