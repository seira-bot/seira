// Command Code's accounts. Seira keeps an added account's key in its data folder; the first instance uses the login of
// `cmd login`, or COMMAND_CODE_API_KEY, which it never writes. Either way the CLI gets the key Seira checked, in its
// environment, where command-code 1.100 reads it before its login file: a login that changes meanwhile is never used.
// Each conversation is bound to the credential its first turn ran on, and a turn on another one sends nothing.
import { createHash, randomBytes, randomUUID, scryptSync } from "node:crypto";
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { writeFileDurably } from "../../atomic.ts";
import { DATA_DIR } from "../../config.ts";
import type { ProviderAuthenticationStart, ProviderAuthenticationStatus } from "../../contracts.ts";
import { userHome } from "../../env-path.ts";
import { PublicError } from "../../public-error.ts";

export const API_KEY_ENV = "COMMAND_CODE_API_KEY";
/** Which Command Code the CLI talks to, and so which account file it reads. */
export const API_TARGET_ENV = ["COMMANDCODE_API_ENV", "COMMANDCODE_API_URL", "COMMANDCODE_SANDBOX"] as const;
/** `COMMANDCODE_API_ENV` picks the account file the CLI reads (1.88.4: getCommandAuthFileName). */
const AUTH_FILES: Record<string, string> = { prod: "auth.json", staging: "auth.staging.json", local: "auth.local.json" };
const KEY_PAGE = "https://commandcode.ai/studio";
const SIGN_IN_MS = 15 * 60_000;
const MAX_FILE_BYTES = 256 * 1024 * 1024;
type Env = Record<string, string | undefined>;

const ADDED_ID = /^commandcode-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const newCommandCodeAccountId = () => `commandcode-${randomUUID()}`;
/** An account added in Seira, whose key Seira keeps; every other instance uses the login outside Seira. */
export const isAddedCommandCodeAccount = (instanceId: string) => ADDED_ID.test(instanceId);

/** The account file `cmd login` writes: `<home>/.commandcode/auth.json`, holding `{apiKey, userName}`. */
export function commandCodeAuthFile(env: Env): string {
  return join(userHome(env), ".commandcode", AUTH_FILES[env.COMMANDCODE_API_ENV ?? ""] ?? AUTH_FILES.prod);
}

const root = () => join(DATA_DIR, "providers", "command-code");
const accountFolder = (instanceId: string) => join(root(), createHash("sha256").update(instanceId).digest("hex"));
const accountFile = (instanceId: string) => join(accountFolder(instanceId), "account.json");
/** HOME of an added account's CLI. A bot's box has this folder and not the key file beside it. */
export const commandCodeHome = (instanceId: string) => join(accountFolder(instanceId), "home");

const codeOf = (error: unknown) => (error as NodeJS.ErrnoException | null)?.code;

/** Makes the folder where it is missing, and closes it to others again: a bot's shell can open the home it writes in.
 * Security: throws on a link, which would keep a key in another folder. */
function ownFolder(path: string): void {
  try { mkdirSync(path, { mode: 0o700 }); } catch (error) { if (codeOf(error) !== "EEXIST") throw error; }
  const stat = lstatSync(path);
  if (!stat.isDirectory()) throw new Error("A Command Code account folder is not a folder.");
  if (process.platform !== "win32" && (stat.mode & 0o777) !== 0o700) chmodSync(path, 0o700);
}

function ownFolders(instanceId?: string): void {
  mkdirSync(join(DATA_DIR, "providers"), { recursive: true, mode: 0o700 });
  ownFolder(root());
  if (instanceId === undefined) return;
  ownFolder(accountFolder(instanceId));
  ownFolder(commandCodeHome(instanceId));
}

/** A file Seira wrote, or null when there is none. Throws on a link or anything else in its place. */
function readOwn(path: string): string | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0)); } catch (error) {
    if (codeOf(error) === "ENOENT") return null;
    throw error;
  }
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) throw new Error("A Command Code account file is not a plain file.");
    return readFileSync(fd, "utf8");
  } finally { closeSync(fd); }
}

/** `epoch` changes with every sign-in and sign-out, so neither an old conversation nor a late sign-in fits a new one. */
interface Account { epoch: string; key?: string }
/** Accounts whose sign-out could not be written anywhere: signed out until this server ends, or until a sign-in is saved. */
const signedOutHere = new Set<string>();
const removed = new Set<string>();
/** Beside the account folders: a sign-out whose key is still on the disk because its own folder refused the change. */
const tombstone = (instanceId: string) => `${accountFolder(instanceId)}.signed-out`;

function readAccount(instanceId: string): Account {
  if (!existsSync(accountFolder(instanceId))) return { epoch: "" };
  ownFolders(instanceId);
  if (existsSync(tombstone(instanceId))) {
    try {
      rmSync(accountFile(instanceId), { force: true });
      rmSync(tombstone(instanceId), { force: true });
    } catch { return { epoch: "" }; }
  }
  const text = readOwn(accountFile(instanceId));
  if (text === null) return { epoch: "" };
  let saved: Partial<Account> | null = null;
  // A JSON error can quote the key it failed on.
  try { saved = JSON.parse(text) as Partial<Account> | null; } catch {}
  if (typeof saved?.epoch !== "string") throw new Error("A Command Code account file cannot be read.");
  const key = typeof saved.key === "string" && saved.key && !signedOutHere.has(instanceId) ? saved.key : undefined;
  return { epoch: saved.epoch, ...(key ? { key } : {}) };
}

function writeAccount(instanceId: string, key?: string): void {
  if (removed.has(instanceId)) throw new PublicError("This account was removed.", 409);
  ownFolders(instanceId);
  writeFileDurably(accountFile(instanceId), JSON.stringify({ epoch: randomUUID(), ...(key ? { key } : {}) }), { mode: 0o600 });
}

export interface CommandCodeCredential {
  key: string;
  /** Names the credential without giving it away; never leaves the server. */
  digest: string;
}

/** The login folders of the instances outside Seira's accounts, which can have a HOME of their own. */
const outsideLogins = new Set<string>();
export const noteOutsideLogin = (env: Env) => { outsideLogins.add(dirname(commandCodeAuthFile(env))); };

/** The credential a turn would run on now, or null when the account is signed out or its files cannot be trusted. */
export function commandCodeCredential(env: Env, instanceId: string): CommandCodeCredential | null {
  try {
    let key: string | undefined, facts: unknown[];
    if (isAddedCommandCodeAccount(instanceId)) {
      const account = readAccount(instanceId);
      key = account.key;
      facts = ["added", account.epoch];
    } else {
      key = env[API_KEY_ENV]?.trim();
      const source = key ? "environment" : "login";
      if (!key) {
        const stored = JSON.parse(readFileSync(commandCodeAuthFile(env), "utf8")) as { apiKey?: unknown } | null;
        key = typeof stored?.apiKey === "string" ? stored.apiKey.trim() : undefined;
      }
      facts = [source, ...API_TARGET_ENV.map((name) => env[name] ?? null)];
    }
    if (key) return { key, digest: digestOf(instanceId, JSON.stringify([instanceId, ...facts, key])) };
  } catch {}
  digests.delete(instanceId);
  return null;
}

/** An added account's environment: its own HOME, and none of the server's Command Code settings, whatever their case. */
export function addedAccountEnvironment(env: Env, instanceId: string): void {
  for (const name of Object.keys(env)) {
    if (/^(?:COMMANDCODE_|COMMAND_CODE_|CMD_)/i.test(name) || /^(?:HOME|USERPROFILE|XDG_(?:CONFIG|DATA|CACHE|STATE)_HOME)$/i.test(name)) delete env[name];
  }
  env.HOME = env.USERPROFILE = commandCodeHome(instanceId);
}

/** Every login outside Seira's accounts, as a box of an added account must not see it. A missing folder is
 * made: a `cmd login` while the box runs would otherwise show up in it. */
export function outsideLoginPaths(): string[] {
  const real = (path: string) => { try { return [realpathSync(path)]; } catch { return []; } };
  const folders = [join(homedir(), ".commandcode"), ...outsideLogins];
  for (const folder of folders) {
    // Where this server may not make it, no `cmd login` of the same user can either.
    try { mkdirSync(folder, { mode: 0o700 }); } catch {}
  }
  return [...new Set(folders.filter((folder) => existsSync(folder)).flatMap((folder) => [
    ...(lstatSync(folder).isSymbolicLink() ? [] : [folder]), ...real(folder), ...Object.values(AUTH_FILES).flatMap((name) => real(join(folder, name))),
  ]))];
}

function digestSecret(): string {
  ownFolders();
  const path = join(root(), "binding.key");
  let secret = readOwn(path);
  if (secret === null) {
    try { writeFileSync(path, randomBytes(32).toString("hex"), { flag: "wx", mode: 0o600 }); } catch (error) { if (codeOf(error) !== "EEXIST") throw error; }
    secret = readOwn(path);
  }
  if (!secret || !/^[0-9a-f]{64}$/.test(secret)) throw new Error("The Command Code binding key cannot be read.");
  return secret;
}

/** A slow hash, as for a password, so the one of each instance's credential is kept in memory. Security: an entry holds
 * the key, so it goes when the account signs out. */
const digests = new Map<string, { of: string; digest: string }>();
function digestOf(instanceId: string, credential: string): string {
  const secret = digestSecret(), of = `${secret}${credential}`, known = digests.get(instanceId);
  if (known?.of === of) return known.digest;
  const digest = scryptSync(credential, secret, 32).toString("hex");
  digests.set(instanceId, { of, digest });
  return digest;
}

/** One conversation's accounts on one instance, by the Start fresh divider its messages follow ("" before any). Each part
 * stays with the account its first turn ran on. */
type ConversationAccounts = Record<string, string>;
/** The account of a conversation from before Seira kept track: no credential matches it. */
const UNTRACKED = "untracked";
const UNREADABLE = "Seira cannot read which Command Code account each conversation belongs to. Restart Seira to repair it.";
const bindingsFile = () => join(root(), "conversations.json");
/** The first look at the earlier conversations failed: none can be told from a new one. */
let untracked = false;
let bindings: { file: string; rows: Map<string, ConversationAccounts> } | null = null;

/** Security: a file that cannot be read throws, so no turn starts on a guess. */
function boundRows(): Map<string, ConversationAccounts> {
  const file = bindingsFile();
  if (bindings?.file === file) return bindings.rows;
  if (untracked) throw new Error(UNREADABLE);
  ownFolders();
  const text = readOwn(file) ?? "{}";
  let rows: Map<string, ConversationAccounts>;
  try { rows = new Map(Object.entries(JSON.parse(text) as Record<string, ConversationAccounts>)); } catch {
    throw new Error(UNREADABLE);
  }
  bindings = { file, rows };
  return rows;
}

function saveRows(rows: Map<string, ConversationAccounts>): void {
  ownFolders();
  writeFileDurably(bindingsFile(), JSON.stringify(Object.fromEntries(rows)), { mode: 0o600 });
  bindings = { file: bindingsFile(), rows };
}

const rowKey = (instanceId: string, threadId: string) => `${instanceId}/${threadId}`;

export function commandCodeAccountsOf(instanceId: string, threadId: string): Readonly<ConversationAccounts> {
  return boundRows().get(rowKey(instanceId, threadId)) ?? {};
}

export function bindCommandCodeAccount(instanceId: string, threadId: string, part: string, digest: string): void {
  const key = rowKey(instanceId, threadId), known = boundRows().get(key);
  if (known?.[part] === digest) return;
  saveRows(new Map(boundRows()).set(key, { ...known, [part]: digest }));
}

/** Whether everything said in a conversation ran on this credential, or on no Command Code account at all. */
export function commandCodeMayRead(env: Env, instanceId: string, threadId: string): boolean {
  try {
    const kept = Object.values(commandCodeAccountsOf(instanceId, threadId));
    if (!kept.length) return true;
    const digest = commandCodeCredential(env, instanceId)?.digest;
    return kept.every((one) => one === digest);
  } catch { return false; }
}

/** Text of one conversation is written into `part` of another, which from now on belongs to the same accounts. Where it
 * already belongs to a different one, no account may read all of it any more. */
export function mixCommandCodeAccounts(fromThreadId: string, toThreadId: string, part: string): void {
  if (fromThreadId === toThreadId || (!bindings && !existsSync(bindingsFile()))) return;
  try {
    const rows = new Map(boundRows());
    let changed = false;
    for (const [key, known] of boundRows()) {
      const instanceId = key.slice(0, key.lastIndexOf("/"));
      if (key !== rowKey(instanceId, fromThreadId)) continue;
      const target = rowKey(instanceId, toThreadId), there = rows.get(target);
      const accounts = new Set([...Object.values(known), ...(there?.[part] === undefined ? [] : [there[part]])]);
      const account = accounts.size === 1 ? [...accounts][0] : UNTRACKED;
      if (there?.[part] === account) continue;
      rows.set(target, { ...there, [part]: account });
      changed = true;
    }
    if (!changed) return;
    // Holds here even when the save fails; the next one that works has it too.
    bindings = { file: bindingsFile(), rows };
    saveRows(rows);
  } catch (error) {
    console.error(`command code: could not note a conversation's account (${codeOf(error) ?? "unknown"})`);
  }
}

/** A new conversation that begins with another one's messages stays with that one's accounts. `part`: it holds only what
 * follows this Start fresh divider ("" before any), as a chat that continues another; absent: a copy, dividers included. */
export function carryCommandCodeAccounts(fromThreadId: string, toThreadId: string, part?: string): void {
  if (!bindings && !existsSync(bindingsFile())) return;
  const carried = [...boundRows()].flatMap(([key, known]): [string, ConversationAccounts][] => {
    const instanceId = key.slice(0, key.lastIndexOf("/"));
    if (key !== rowKey(instanceId, fromThreadId)) return [];
    if (part === undefined) return [[rowKey(instanceId, toThreadId), known]];
    return known[part] === undefined ? [] : [[rowKey(instanceId, toThreadId), { "": known[part] }]];
  });
  if (carried.length) saveRows(new Map([...boundRows(), ...carried]));
}

export interface TrackedConversation { threadId: string; instanceIds: readonly string[]; /** Its Start fresh dividers. */ parts: readonly string[] }

/** Called once at start, before any turn. Where no account was kept yet, or the file is damaged, `ran` names every
 * conversation that may have used Command Code: its account is unknown, so it stays as history. */
export function trackCommandCodeAccounts(ran: () => Iterable<TrackedConversation>): void {
  try {
    if (existsSync(bindingsFile())) {
      try { boundRows(); return; } catch { renameSync(bindingsFile(), `${bindingsFile()}.damaged`); }
    }
    const rows = new Map<string, ConversationAccounts>();
    bindings = null;
    for (const { threadId, instanceIds, parts } of ran()) {
      const unknown = Object.fromEntries(["", ...parts].map((part) => [part, UNTRACKED]));
      for (const instanceId of instanceIds) rows.set(rowKey(instanceId, threadId), unknown);
    }
    // Known here even when the save fails; the next start then looks again.
    bindings = { file: bindingsFile(), rows };
    saveRows(rows);
    untracked = false;
  } catch (error) {
    untracked = bindings === null;
    console.error(`command code: could not keep track of accounts (${codeOf(error) ?? "unknown"})`);
  }
}

/** Drops the rows of conversations that `needed` does not name. Security: a conversation without a row may be read by every
 * account, so call it only where no turn runs, and name each one whose text is still kept anywhere. */
export function pruneCommandCodeAccounts(needed: () => ((threadId: string) => boolean) | null): void {
  if (!bindings && !existsSync(bindingsFile())) return;
  try {
    const keeps = needed();
    if (!keeps) return;
    const rows = new Map([...boundRows()].filter(([key]) => keeps(key.slice(key.lastIndexOf("/") + 1))));
    if (rows.size !== boundRows().size) saveRows(rows);
  } catch (error) {
    console.error(`command code: could not drop the accounts of deleted conversations (${codeOf(error) ?? "unknown"})`);
  }
}

/** Signs an added account out: the key goes, and no turn or late sign-in from before counts any more. Throws only when
 * nothing of it could be saved; the account is then signed out until this server ends. */
export function signOutCommandCodeAccount(instanceId: string): void {
  signedOutHere.add(instanceId);
  digests.delete(instanceId);
  const attempts = [
    () => writeAccount(instanceId),
    // A full disk refuses a write but not a removal.
    () => rmSync(accountFile(instanceId), { force: true }),
    () => writeFileSync(tombstone(instanceId), "", { mode: 0o600 }),
  ];
  let failure: unknown;
  for (const attempt of attempts) {
    try {
      attempt();
      signedOutHere.delete(instanceId);
      return;
    } catch (error) { failure ??= error; }
  }
  throw failure;
}

/** Closed folders a bot made in its home (a module cache) keep `rm` out; only real folders are opened, never a link. */
function openFolders(path: string): void {
  if (!lstatSync(path).isDirectory()) return;
  chmodSync(path, 0o700);
  for (const name of readdirSync(path)) openFolders(join(path, name));
}

/** Deletes a removed account's key and everything its CLI kept. Throws only while the key is still there. */
export function removeCommandCodeAccount(instanceId: string): void {
  if (!isAddedCommandCodeAccount(instanceId)) return;
  signOutCommandCodeAccount(instanceId);
  const folder = accountFolder(instanceId);
  // A sign-out can end with a note beside a key it could not delete, and nobody reads that note once the account is gone.
  if (existsSync(folder)) rmSync(accountFile(instanceId), { force: true });
  removed.add(instanceId);
  const bestEffort = (step: () => void) => {
    try { step(); } catch (error) {
      console.error(`command code: some files of a removed account stay behind (${codeOf(error) ?? "unknown"})`);
    }
  };
  bestEffort(() => {
    const rows = new Map([...boundRows()].filter(([key]) => !key.startsWith(`${instanceId}/`)));
    if (rows.size !== boundRows().size) saveRows(rows);
  });
  bestEffort(() => { if (existsSync(folder)) openFolders(folder); });
  bestEffort(() => rmSync(folder, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 }));
  bestEffort(() => rmSync(tombstone(instanceId), { force: true }));
}

/** The sign-in of an added account: the person makes a key in Command Code Studio and pastes it. */
export function commandCodeKeySignIn(instanceId: string, stopAll: () => Promise<void>, now: () => number = Date.now) {
  let flow: { id: string; epoch: string; expires: number; phase: ProviderAuthenticationStatus["phase"] } | null = null;
  const facts = (one: NonNullable<typeof flow>) => ({ flowId: one.id, authorizationUrl: KEY_PAGE, expiresAt: new Date(one.expires).toISOString() });
  const current = (flowId: string) => {
    if (!flow || flow.id !== flowId) throw new PublicError("This sign-in is no longer available. Start a new one.", 404);
    if (flow.phase === "waiting" && flow.expires <= now()) flow.phase = "expired";
    return flow;
  };
  return {
    startAuthentication: async (): Promise<ProviderAuthenticationStart> => {
      flow = { id: randomUUID(), epoch: readAccount(instanceId).epoch, expires: now() + SIGN_IN_MS, phase: "waiting" };
      return { phase: "waiting", ...facts(flow) };
    },
    getAuthentication: async (flowId: string): Promise<ProviderAuthenticationStatus> => {
      const one = current(flowId);
      return { phase: one.phase, ...facts(one) };
    },
    completeAuthentication: async (flowId: string, pasted: string): Promise<void> => {
      const one = current(flowId), key = pasted.trim();
      if (one.phase !== "waiting") throw new PublicError("This sign-in ended. Start a new one.", 409);
      if (!/^[\x21-\x7e]{8,512}$/.test(key)) throw new PublicError("Paste the whole Command Code API key, without spaces.", 400);
      if (readAccount(instanceId).epoch !== one.epoch) {
        one.phase = "expired";
        throw new PublicError("This account changed during the sign-in. Start a new one.", 409);
      }
      writeAccount(instanceId, key);
      signedOutHere.delete(instanceId);
      one.phase = "succeeded";
      await stopAll();
    },
    cancelAuthentication: async (): Promise<void> => { if (flow?.phase === "waiting") flow.phase = "cancelled"; },
    signOut: async (): Promise<void> => {
      if (flow?.phase === "waiting") flow.phase = "cancelled";
      try { signOutCommandCodeAccount(instanceId); } finally { await stopAll(); }
    },
  };
}
