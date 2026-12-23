import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readSync, type Stats } from "node:fs";
import { dirname } from "node:path";

import { PublicError } from "../public-error.ts";
import type { AntigravityRuntime } from "./antigravity-runtime.ts";
import { clearSignInScratch, readSignInState, removeStoredToken, revokeSignInState, writeSignInState } from "./antigravity-sign-in-state.ts";

/** Token identities a runtime refused: they read signed out until a sign-in is accepted. A status read never clears one. */
const refusedTokens = new Map<string, Set<string>>();
/** Security: token identities written by a sign-in the browser session that started it never took. Accepting another
 * sign-in does not clear one: only a token of its own, or none, replaces it. */
const unacceptedTokens = new Map<string, Set<string>>();
/** Security: tokens of another Google sign-in, found when a model lookup exited without having shown that the account is
 * signed in. No runtime's exit accepts one. The next sign-in removes it, since an account that reads signed out is offered
 * no sign-out. In memory only: a restart accepts no token but the stored state's own. */
const unprovenTokens = new Map<string, Set<string>>();
/** Security: accounts with a runtime that was refused since a token was last accepted. Until a sign-in, or a runtime that
 * started on the accepted token, has a token accepted again, no refresh counts by its Google sign-in alone. */
const refusedSince = new Set<string>();
/** Accounts the owner signed out since their last accepted sign-in. A token a runtime rewrites after that sign-out is a
 * leftover, not a new credential: a new sign-in may remove it. A token for an account that is not in this set stays set
 * aside. */
const signedOutAccounts = new Set<string>();
const addStamp = (stamps: Map<string, Set<string>>, tokenPath: string, stamp: string) => stamps.set(tokenPath, (stamps.get(tokenPath) ?? new Set<string>()).add(stamp));
/** Security: the stamp of the one stored token a sign-in accepted, by token path. Once an account has stored state, no
 * other token is usable after a restart, whatever the token file looks like. */
const acceptedTokens = new Map<string, string | null>();
/** The Google sign-in of the token accepted last, as last read. It vouches for a token only while `stamp` is still the
 * accepted one; it outlives a refusal and a restart, so that another sign-in's token is known as one. */
const acceptedGrants = new Map<string, { stamp: string; grant: string | null }>();
/** Accounts with stored state, or with state this process tried to store. An account without it predates the state. */
const accountsWithState = new Set<string>();
/** Accounts whose last refusal or sign-out did not finish on disk, or whose stored state could not be trusted. A token
 * a runtime rewrites is never accepted for one of them; only an accepted sign-in clears it. */
const uncertainAccounts = new Set<string>();
/** Accounts whose state could not be renewed at start: nothing is available for them until one durable write works. */
const leaseFailed = new Set<string>();
/** A refusal or sign-out whose durable steps did not all finish, by token path. The account stays unavailable and the
 * steps are retried when it is used, on a timer and at shutdown. `stamp` is the token to remove: "any" for a sign-out. */
type PendingTransition = { stamp: string | "any"; token: boolean; revoke: boolean };
const pendingTransitions = new Map<string, PendingTransition>();
const RETRY_MS = 60_000;
/** Names this run in every state it writes. A state whose run never wrote `clean: true` was cut short: a crash, a kill, a
 * refused final write or a transition still pending. */
let runEpoch = randomUUID();
/** Accounts whose stored state says, or may say, that this run ended clean: a write that reports a failure can have
 * replaced the file already. */
const markedClean = new Set<string>();
let retryTimer: ReturnType<typeof setInterval> | undefined;
const refuseToken = (tokenPath: string, stamp: string) => addStamp(refusedTokens, tokenPath, stamp);
const usableTokenEntry = (info: Stats) => info.isFile() && info.size > 0 && info.size <= 1024 * 1024;
const tokenStamp = (info: Stats) => `${info.dev}:${info.ino}:${info.size}:${info.mtimeMs}`;

/** `grant` names the Google sign-in a usable token belongs to: a refresh keeps it, another sign-in does not. */
type TokenSnapshot = { stamp: string; usable: boolean; grant: string | null };

function tokenGrant(contents: string): string | null {
  try {
    const { client_id: client, refresh_token: refresh } = JSON.parse(contents) as { client_id?: unknown; refresh_token?: unknown };
    return typeof refresh === "string" && refresh ? createHash("sha256").update(JSON.stringify([client, refresh])).digest("hex") : null;
  } catch {
    return null;
  }
}

/** The stored token as one open sees it: the identity comes from the descriptor its contents are read through, and a
 * token that changes while it is read is not usable. O_NONBLOCK keeps a planted FIFO from hanging it. Null when nothing
 * opens there. */
function tokenSnapshot(tokenPath: string): TokenSnapshot | null {
  let fd: number | null = null;
  try {
    fd = openSync(tokenPath, process.platform === "win32" ? "r" : constants.O_RDONLY | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    const stamp = tokenStamp(info);
    if (!usableTokenEntry(info)) return { stamp, usable: false, grant: null };
    const contents = Buffer.alloc(info.size);
    let read = 0;
    while (read < contents.length) {
      const bytes = readSync(fd, contents, read, contents.length - read, read);
      if (bytes === 0) break;
      read += bytes;
    }
    const usable = read === contents.length && tokenStamp(fstatSync(fd)) === stamp;
    return { stamp, usable, grant: usable ? tokenGrant(contents.toString("utf8")) : null };
  } catch {
    return null;
  } finally {
    try { if (fd !== null) closeSync(fd); } catch {}
  }
}
const currentTokenStamp = (tokenPath: string): string | null => tokenSnapshot(tokenPath)?.stamp ?? null;
/** A sign-in under way, or finished and not taken yet, by token path, with the token identity stored before it began.
 * Until it is accepted only that token can count: what its runtime writes is an answer no browser session has taken. */
const signInsUnderWay = new Map<string, { key: object; before: string | null }>();
/** Accounts whose runtime answered `authenticate` with success and stored no token file here, in a sign-in its browser
 * session accepted (`agy acp` 1.5.19 ignores GEMINI_HOME and keeps its own login). Each belongs to the provider instance
 * that confirmed it and holds only on the runtime that signed in, since that runtime keeps the login. In memory only. */
const confirmedSignIns = new Map<string, { owner: object; runtime: string }>();
/** Moves on with every accepted sign-in, sign-out, removed profile and replaced instance: a refusal read by a lookup
 * that began before one of those belongs to the account as it was then. */
const signInGenerations = new Map<string, number>();
const nextSignInGeneration = (tokenPath: string) => signInGenerations.set(tokenPath, (signInGenerations.get(tokenPath) ?? 0) + 1);

/** Stands for the provider instance of an earlier run in a confirmation read back from disk, until an instance adopts it. */
const STORED_OWNER = {};
const loadedStates = new Set<string>();

/** Security: the accepted token, the refusals, the tokens set aside, the sign-in under way and the confirmation of each
 * account survive a restart. After a restart a stored token is usable only when the stored state names it as accepted,
 * or when the account has no stored state at all (it predates the state, and its token becomes the accepted one). A
 * sign-in that was under way when the process ended counts as interrupted: the token it wrote, which no browser session
 * took, is set aside. A state file that cannot be read, or that a commit that did not finish left a scratch file for,
 * makes every stored token unusable until a new sign-in is accepted. */
function loadSignInState(tokenPath: string): void {
  if (loadedStates.has(tokenPath)) return;
  loadedStates.add(tokenPath);
  const stored = readSignInState(tokenPath);
  if (stored.kind === "absent") {
    const token = tokenSnapshot(tokenPath);
    if (!token?.usable) return;
    acceptedTokens.set(tokenPath, token.stamp);
    acceptedGrants.set(tokenPath, { stamp: token.stamp, grant: token.grant });
    renewLease(tokenPath);
    return;
  }
  accountsWithState.add(tokenPath);
  const state = stored.kind === "stored" ? stored.state : null;
  if (!state) uncertainAccounts.add(tokenPath);
  // Security: what an earlier run accepted is uncertain when that run did not end cleanly: it may have had a refusal or
  // a sign-out it could not store. Nothing accepted before this start is available until a new sign-in commits.
  const cutShort = state?.run != null && !state.run.clean;
  if (cutShort) uncertainAccounts.add(tokenPath);
  if (state?.signedOut) signedOutAccounts.add(tokenPath);
  if (state?.refusedSince) refusedSince.add(tokenPath);
  const interrupted = state === null ? { before: null } : state.pending;
  acceptedTokens.set(tokenPath, cutShort ? null : state?.accepted ?? null);
  const token = tokenSnapshot(tokenPath);
  const grant = state?.grant ?? (token !== null && token.stamp === state?.accepted ? token.grant : null);
  if (state && grant !== null) acceptedGrants.set(tokenPath, { stamp: state.accepted ?? "", grant });
  for (const stamp of state?.refused ?? []) refuseToken(tokenPath, stamp);
  for (const stamp of state?.unaccepted ?? []) addStamp(unacceptedTokens, tokenPath, stamp);
  if (state?.confirmed && !cutShort) confirmedSignIns.set(tokenPath, { owner: STORED_OWNER, runtime: state.confirmed.runtime });
  if (interrupted) {
    const stamp = token?.stamp ?? null;
    if (stamp !== null && stamp !== interrupted.before) addStamp(unacceptedTokens, tokenPath, stamp);
  }
  renewLease(tokenPath);
}

/** Security: at start nothing the stored state grants is available until one durable write of the state works. When it
 * does not, the account stays unavailable for this run; the next sign-in attempt tries again. */
function renewLease(tokenPath: string): void {
  if (!persistSignInState(tokenPath)) leaseFailed.add(tokenPath);
}

function persistSignInState(tokenPath: string, clean = false): boolean {
  const held = signInsUnderWay.get(tokenPath);
  const confirmed = confirmedSignIns.get(tokenPath);
  const grant = acceptedGrants.get(tokenPath)?.grant;
  accountsWithState.add(tokenPath);
  if (clean) markedClean.add(tokenPath);
  const saved = writeSignInState(tokenPath, {
    accepted: acceptedTokens.get(tokenPath) ?? null,
    ...(grant ? { grant } : {}),
    ...(signedOutAccounts.has(tokenPath) ? { signedOut: true as const } : {}),
    ...(refusedSince.has(tokenPath) ? { refusedSince: true as const } : {}),
    refused: [...(refusedTokens.get(tokenPath) ?? [])],
    unaccepted: [...(unacceptedTokens.get(tokenPath) ?? [])],
    pending: held ? { before: held.before } : null,
    confirmed: confirmed ? { runtime: confirmed.runtime } : null,
    run: { epoch: runEpoch, clean },
  });
  if (saved) {
    leaseFailed.delete(tokenPath);
    if (!clean) markedClean.delete(tokenPath);
    return true;
  }
  // Security: the stored state says clean and lacks this change, so the next start would trust it. Setting it aside needs
  // no free space.
  if (!clean && markedClean.has(tokenPath) && revokeSignInState(tokenPath)) markedClean.delete(tokenPath);
  console.warn("antigravity: could not store the sign-in state of an account");
  return false;
}

/** Forgets what this process holds about every account, as a restart does. The stored state stays. */
export function dropAntigravitySignInMemory(): void {
  for (const memory of [refusedTokens, unacceptedTokens, unprovenTokens, acceptedTokens, acceptedGrants, tokenWatchers, modelLookups, signInsUnderWay, confirmedSignIns, signInGenerations, signInRuntimes]) memory.clear();
  signedOutAccounts.clear();
  refusedSince.clear();
  loadedStates.clear();
  accountsWithState.clear();
  uncertainAccounts.clear();
  leaseFailed.clear();
  markedClean.clear();
  pendingTransitions.clear();
  runEpoch = randomUUID();
  if (retryTimer) clearInterval(retryTimer);
  retryTimer = undefined;
}

/** Runtime processes of an account that started on its accepted token, by token path: each holds that token's stamp. A
 * watcher vouches for a token its runtime rewrites only once `vouching` is set. A refused watcher stays until its runtime
 * exits, so a token it may still write is set aside then. `ownOnly` marks one that started on a refresh not accepted
 * yet: it vouches only for that Google sign-in, until a token is accepted. */
type TokenWatcher = { stamp: string; vouching: boolean; refused: boolean; ownOnly: boolean };
const tokenWatchers = new Map<string, Set<TokenWatcher>>();

/** What a caller does with its runtime's watcher: `vouch` once the runtime has shown the account is signed in, `refuse`
 * when the runtime was refused. */
export interface AntigravityRuntimeWatch {
  vouch(): void;
  refuse(): void;
}

/** An account runtime process starts. A token it rewrites while running (a refresh) stays the accepted one, once its
 * runtime has stored it, and only while the account has no sign-in under way and nothing refused or set aside it. With
 * `vouching` false, nothing it writes is accepted until `vouch` is called. */
export function watchAntigravityAccountRuntime(tokenPath: string, exited: Promise<void>, vouching = true): AntigravityRuntimeWatch {
  const none = { vouch: () => {}, refuse: () => {} };
  loadSignInState(tokenPath);
  if (accountHeld(tokenPath)) return none;
  const stamp = acceptedTokens.get(tokenPath) ?? null;
  const started = stamp === null ? null : tokenSnapshot(tokenPath);
  if (stamp === null) return none;
  if (started?.stamp === stamp) acceptedGrants.set(tokenPath, { stamp, grant: started.grant });
  // Security: a runtime that vouches for nothing yet is watched over any token file, so a refusal of it always counts.
  else if (vouching && !(started && refreshOfAccepted(tokenPath, started))) return none;
  const watcher: TokenWatcher = { stamp, vouching, refused: false, ownOnly: started?.stamp !== stamp };
  const generation = signInGenerations.get(tokenPath) ?? 0;
  const watchers = tokenWatchers.get(tokenPath) ?? new Set<TokenWatcher>();
  watchers.add(watcher);
  tokenWatchers.set(tokenPath, watchers);
  void exited.then(() => {
    // Security: the token file is shared by every runtime of the account, so what a refused runtime may have written is
    // set aside for all of them, not only for its own watcher.
    if (watcher.refused) setAsideUnaccepted(tokenPath);
    else if (watcher.vouching) acceptRefreshedToken(tokenPath);
    else noteUnproven(tokenPath);
    watchers.delete(watcher);
    if (!watchers.size && tokenWatchers.get(tokenPath) === watchers) tokenWatchers.delete(tokenPath);
  });
  return {
    vouch: () => { if (!watcher.refused) watcher.vouching = true; },
    refuse: () => {
      watcher.refused = true;
      watcher.vouching = false;
      if (generation !== (signInGenerations.get(tokenPath) ?? 0)) return;
      refusedSince.add(tokenPath);
      persistSignInState(tokenPath);
    },
  };
}

function setAsideUnaccepted(tokenPath: string): void {
  const token = tokenSnapshot(tokenPath);
  if (token === null || token.stamp === acceptedTokens.get(tokenPath)) return;
  addStamp(unacceptedTokens, tokenPath, token.stamp);
  persistSignInState(tokenPath);
}

/** A lookup ended without an answer about the account. A token of the sign-in accepted now is a refresh, its own or a
 * turn's, and stays for a runtime that vouches to accept. While a sign-in is under way, only the token stored
 * before it began can be the lookup's: any other is for that sign-in to accept or set aside. */
function noteUnproven(tokenPath: string): void {
  const token = tokenSnapshot(tokenPath);
  const held = signInsUnderWay.get(tokenPath);
  if (token === null || ownToken(tokenPath, token) || (held && held.before !== token.stamp)) return;
  addStamp(unprovenTokens, tokenPath, token.stamp);
}

/** The accepted token, or another one of the same Google sign-in. */
function ownToken(tokenPath: string, token: TokenSnapshot): boolean {
  const accepted = acceptedTokens.get(tokenPath) ?? null;
  const own = acceptedGrants.get(tokenPath);
  return token.stamp === accepted || Boolean(own && own.stamp === accepted && own.grant !== null && own.grant === token.grant);
}

/** Security: the token is the accepted Google sign-in with a new access token, whichever runtime of the account stored it.
 * It gives no access the accepted token did not give. Never for an account with nothing accepted, one in an uncertain
 * state, one with a sign-in under way, or one refused since. */
function refreshOfAccepted(tokenPath: string, token: TokenSnapshot): boolean {
  if ((acceptedTokens.get(tokenPath) ?? null) === null || refusedSince.has(tokenPath) || uncertainAccounts.has(tokenPath) || signInsUnderWay.has(tokenPath)) return false;
  return token.usable && !setAsideStamp(tokenPath, token.stamp) && ownToken(tokenPath, token);
}

const setAsideStamp = (tokenPath: string, stamp: string): boolean =>
  [refusedTokens, unacceptedTokens, unprovenTokens].some((stamps) => stamps.get(tokenPath)?.has(stamp));

/** Model lookups whose runtime has not exited yet, by token path. A lookup may write the token file, and nothing tells
 * its token from the one of a sign-in under way, so the two never run together. */
type ModelLookup = { stop(): void; stopped: Promise<void> };
const modelLookups = new Map<string, Set<ModelLookup>>();

/** Throws while a sign-in is under way on the profile. Call it with nothing awaited before the lookup's runtime starts. */
export function assertAntigravityLookupMayStart(tokenPath: string): void {
  loadSignInState(tokenPath);
  if (signInsUnderWay.has(tokenPath)) throw new Error(SIGN_IN_UNDER_WAY);
}

export function trackAntigravityLookup(tokenPath: string, stop: () => void, exited: Promise<void>): void {
  const running = modelLookups.get(tokenPath) ?? new Set<ModelLookup>();
  modelLookups.set(tokenPath, running);
  const lookup: ModelLookup = {
    stop,
    stopped: exited.then(() => {
      running.delete(lookup);
      if (!running.size && modelLookups.get(tokenPath) === running) modelLookups.delete(tokenPath);
    }),
  };
  running.add(lookup);
}

export function stopAntigravityLookups(tokenPath: string): void {
  for (const lookup of modelLookups.get(tokenPath) ?? []) lookup.stop();
}

/** Security: while any runtime of the account has not vouched (a lookup still running, or one refused and not yet
 * exited), the token file may hold what it wrote, so no other runtime's exit accepts it. */
function acceptRefreshedToken(tokenPath: string): void {
  const accepted = acceptedTokens.get(tokenPath) ?? null;
  const watchers = [...tokenWatchers.get(tokenPath) ?? []];
  if (accepted === null || accountHeld(tokenPath) || uncertainAccounts.has(tokenPath) || signInsUnderWay.has(tokenPath) || watchers.some((watcher) => !watcher.vouching)) return;
  const token = tokenSnapshot(tokenPath);
  if (!token?.usable || token.stamp === accepted || setAsideStamp(tokenPath, token.stamp)) return;
  if (!watchers.some((watcher) => watcher.stamp === accepted && !watcher.ownOnly) && !refreshOfAccepted(tokenPath, token)) return;
  const wasRefused = refusedSince.delete(tokenPath);
  const earlierGrant = acceptedGrants.get(tokenPath);
  acceptedTokens.set(tokenPath, token.stamp);
  acceptedGrants.set(tokenPath, { stamp: token.stamp, grant: token.grant });
  if (!persistSignInState(tokenPath)) {
    acceptedTokens.set(tokenPath, accepted);
    if (wasRefused) refusedSince.add(tokenPath);
    if (earlierGrant) acceptedGrants.set(tokenPath, earlierGrant);
    else acceptedGrants.delete(tokenPath);
    return;
  }
  // Security: a runtime that is still running may refresh again. Only watchers that vouch, are not refused and hold the
  // old accepted stamp move on, so the next refresh of that runtime is accepted too.
  for (const watcher of watchers) {
    if (watcher.vouching && !watcher.refused && watcher.stamp === accepted) { watcher.stamp = token.stamp; watcher.ownOnly = false; }
  }
}

/** A runtime by the executable and harness the resolver chose, and the version it reported. */
export function antigravityRuntimeIdentity(runtime: Pick<AntigravityRuntime, "executablePath" | "harnessPath" | "version">): string {
  return JSON.stringify([runtime.executablePath, runtime.harnessPath, runtime.version]);
}

/** The account's sign-in as a lookup starting now sees it, so a refusal it reads later is held against that one only. */
export interface AntigravitySignInSeen {
  generation: number;
  stamp: string | null;
}

export function antigravitySignInSeen(tokenPath: string): AntigravitySignInSeen {
  loadSignInState(tokenPath);
  return { generation: signInGenerations.get(tokenPath) ?? 0, stamp: currentTokenStamp(tokenPath) };
}

/** `refusedBy`, the runtime that asked for a Google sign-in, refuses the stored token everywhere until a sign-in is
 * accepted, and ends a sign-in confirmed without a token only when it is the runtime that signed in. When which runtime
 * asked is not known, it ends that sign-in anyway and moves the account on as a sign-out does. Given what a lookup saw
 * when it began, a sign-in accepted since then stands, and a token written since is not the one refused. */
export function noteAntigravitySignInRequired(
  tokenPath: string,
  refusedBy: Pick<AntigravityRuntime, "executablePath" | "harnessPath" | "version"> | undefined,
  seen?: AntigravitySignInSeen,
): void {
  loadSignInState(tokenPath);
  if (seen && seen.generation !== (signInGenerations.get(tokenPath) ?? 0)) return;
  refusedSince.add(tokenPath);
  const hadConfirmation = confirmedSignIns.has(tokenPath);
  if (!refusedBy) {
    confirmedSignIns.delete(tokenPath);
    nextSignInGeneration(tokenPath);
  } else if (confirmedSignIns.get(tokenPath)?.runtime === antigravityRuntimeIdentity(refusedBy)) confirmedSignIns.delete(tokenPath);
  const endedConfirmation = hadConfirmation && !confirmedSignIns.has(tokenPath);
  const token = tokenSnapshot(tokenPath);
  const stamp = token?.stamp ?? null;
  const refused = token !== null && stamp !== null && (!seen || seen.stamp === stamp);
  if (refused) {
    // Security: a refresh that is not stored as the accepted token yet stands for the accepted sign-in.
    const own = ownToken(tokenPath, token);
    refuseToken(tokenPath, stamp);
    if (own) acceptedTokens.set(tokenPath, null);
  }
  // Security: a turn was refused, so the accepted sign-in ends, whatever the token file holds at this moment.
  if (!seen) acceptedTokens.set(tokenPath, null);
  if (!refused && !endedConfirmation) return void persistSignInState(tokenPath);
  commitTransition(tokenPath, { stamp: refused ? stamp : null, revoke: endedConfirmation });
}

/** Security: a refusal or sign-out takes effect on disk in independent durable steps, each of which alone leaves the
 * credential unavailable after a restart: the stored token is removed, the stored state is set aside when it grants a
 * confirmation, and a new state clears the accepted record. None of them needs more than the file system's rename and
 * unlink. If the new state cannot be stored, the transition stays pending and is retried; the account is unavailable
 * meanwhile. True when the new state is stored. */
function commitTransition(tokenPath: string, wanted: { stamp: string | "any" | null; revoke: boolean }): boolean {
  pendingTransitions.set(tokenPath, { stamp: wanted.stamp ?? "any", token: wanted.stamp !== null, revoke: wanted.revoke });
  const done = runPendingTransition(tokenPath);
  if (!done) {
    uncertainAccounts.add(tokenPath);
    console.warn("antigravity: a refusal or sign-out could not be fully stored; it will be retried");
    ensureRetryTimer();
  }
  return done;
}

function runPendingTransition(tokenPath: string): boolean {
  const pending = pendingTransitions.get(tokenPath);
  if (!pending) return true;
  if (pending.token) {
    const current = currentTokenStamp(tokenPath);
    if (pending.stamp === "any" || current === null || current === pending.stamp) {
      if (removeStoredToken(tokenPath)) pending.token = false;
    } else pending.token = false;
  }
  if (pending.revoke && revokeSignInState(tokenPath)) pending.revoke = false;
  const stored = persistSignInState(tokenPath);
  if (stored) {
    pending.revoke = false;
    clearSignInScratch(tokenPath);
  }
  if (!stored || pending.token) return false;
  pendingTransitions.delete(tokenPath);
  return true;
}

/** The server calls this in a graceful shutdown once every provider was disposed without an error, and again right
 * before it exits, and nowhere else: a process exit alone does not confirm that disposal. No other shutdown job counts. It retries
 * every pending transition, then marks this run clean in each account whose state it wrote and that has nothing pending.
 * A write that fails changes nothing, and the next start finds the run cut short. Any later write of the state marks the
 * run unclean again until the next call, and one that fails sets the stored state aside.
 *
 * Security: a run that ended in a crash, a kill or a power loss stays unclean, and its token is refused at the next
 * start. Recording on disk that a refusal or sign-out begins, and refusing only then, would not do: the disk that cannot
 * store the refusal cannot store its beginning either, and the next start could not tell such a run from one in which
 * nothing was refused. A new sign-in costs less than a token used after its owner signed out. */
export function finishAntigravityRun(): void {
  retryAntigravityPendingTransitions();
  for (const tokenPath of accountsWithState) {
    if (pendingTransitions.has(tokenPath) || leaseFailed.has(tokenPath)) continue;
    if (!existsSync(dirname(dirname(tokenPath)))) continue;
    persistSignInState(tokenPath, true);
  }
}

function ensureRetryTimer(): void {
  if (retryTimer || !pendingTransitions.size) return;
  retryTimer = setInterval(() => {
    retryAntigravityPendingTransitions();
    if (!pendingTransitions.size && retryTimer) {
      clearInterval(retryTimer);
      retryTimer = undefined;
    }
  }, RETRY_MS);
  retryTimer.unref?.();
}

/** Retries every refusal and sign-out that did not finish on disk. Runs on a timer, when the account is used, and at a
 * graceful shutdown. */
export function retryAntigravityPendingTransitions(): void {
  for (const tokenPath of pendingTransitions.keys()) runPendingTransition(tokenPath);
}

/** Nothing is available for an account whose start-up write failed or whose refusal or sign-out is not stored yet. */
function accountHeld(tokenPath: string): boolean {
  if (pendingTransitions.has(tokenPath)) runPendingTransition(tokenPath);
  return pendingTransitions.has(tokenPath) || leaseFailed.has(tokenPath);
}

/** Security: sign-in runtimes that have not exited yet, by token path and the sign-in's key, from every provider instance
 * on that profile. `letGo` marks one no browser session can take any more: what it wrote is set aside once it exits. */
const signInRuntimes = new Map<string, Map<object, SignInRuntime>>();
type SignInRuntime = { letGo: boolean; stopped: Promise<void> };

const SIGN_IN_STOPPING = "An earlier Google sign-in for this account is still stopping. Try again in a moment.";
const SIGN_IN_UNDER_WAY = "A Google sign-in for this Antigravity account is under way. Read the models again after it ends.";
const LOOKUP_STOPPING = "Seira still reads this account's models. Try again in a moment.";
const SIGN_IN_NOT_SAVED = "Google sign-in could not be saved. Sign in again in a moment.";
const SIGN_OUT_NOT_SAVED = "Signing out could not be saved. Try again in a moment.";
const SIGN_IN_UNAVAILABLE = "Google sign-in cannot start for this account right now. Try again in a moment.";
const UNACCEPTED_TOKEN = "This Antigravity account still stores a token from a Google sign-in nobody accepted. Sign out of Antigravity, then sign in again.";

function setAsideSignIn(tokenPath: string, key: object): void {
  loadSignInState(tokenPath);
  const held = signInsUnderWay.get(tokenPath);
  if (held?.key !== key) return;
  signInsUnderWay.delete(tokenPath);
  const stamp = currentTokenStamp(tokenPath);
  if (stamp !== null && stamp !== held.before) addStamp(unacceptedTokens, tokenPath, stamp);
  persistSignInState(tokenPath);
}

/** Stops the profile's model lookups, then settles once neither one of them nor a sign-in runtime is left on the profile,
 * from whichever provider instance started it, or after `timeoutMs` while one still runs. */
export async function antigravityProfileFree(tokenPath: string, timeoutMs: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"late">((resolve) => {
    timer = setTimeout(() => resolve("late"), timeoutMs);
    timer.unref?.();
  });
  try {
    for (;;) {
      const lookups = [...modelLookups.get(tokenPath) ?? []];
      const running = [...signInRuntimes.get(tokenPath)?.values() ?? [], ...lookups];
      if (!running.length) return;
      stopAntigravityLookups(tokenPath);
      if ((await Promise.race([Promise.all(running.map((entry) => entry.stopped)), deadline])) === "late") return;
    }
  } finally {
    clearTimeout(timer);
  }
}

/** Security: through a linked folder a removal would reach another folder's token. */
function folderIsLink(tokenPath: string): boolean {
  try { return lstatSync(dirname(tokenPath)).isSymbolicLink(); } catch { return false; }
}

/** A stored token the account does not have: one of another Google sign-in than the one accepted last, or any token
 * written after the owner signed out. While the sign-in of the last accepted token is not known, nothing tells another
 * sign-in's token from a refresh, and the token stays. */
function leftoverToken(tokenPath: string, token: TokenSnapshot): boolean {
  if (signedOutAccounts.has(tokenPath)) return true;
  const known = acceptedGrants.get(tokenPath)?.grant ?? null;
  return known !== null && token.usable && token.stamp !== acceptedTokens.get(tokenPath) && token.grant !== known;
}

/** A sign-in named by `key` begins, with the token stored now as the one that may count until it is accepted. Security:
 * not while another sign-in, or a sign-in runtime or model lookup that has not exited, holds the profile, nor over a token set aside from
 * a sign-in nobody took, which the new runtime would read. A token of another sign-in goes first, since the runtime could
 * confirm this one with it and store none. Nothing else is removed: a stored token can be the account's own. */
export function holdAntigravitySignIn(tokenPath: string, key: object): void {
  loadSignInState(tokenPath);
  if (pendingTransitions.has(tokenPath)) runPendingTransition(tokenPath);
  if (pendingTransitions.has(tokenPath)) throw new PublicError(SIGN_IN_UNAVAILABLE, 503);
  if (leaseFailed.has(tokenPath) && !persistSignInState(tokenPath)) throw new PublicError(SIGN_IN_UNAVAILABLE, 503);
  if (signInsUnderWay.has(tokenPath) || signInRuntimes.get(tokenPath)?.size) throw new PublicError(SIGN_IN_STOPPING, 409);
  if (modelLookups.get(tokenPath)?.size) throw new PublicError(LOOKUP_STOPPING, 409);
  acceptRefreshedToken(tokenPath);
  const stored = tokenSnapshot(tokenPath);
  let before = stored?.stamp ?? null;
  if (before !== null && unacceptedTokens.get(tokenPath)?.has(before)) {
    // The owner signed this account out, and no runtime of it is left to write again: what a runtime wrote after the
    // sign-out is a leftover. Remove it so the new sign-in starts clean. A token of any other account stays set aside.
    if (!signedOutAccounts.has(tokenPath) || tokenWatchers.get(tokenPath)?.size || !removeStoredToken(tokenPath)) throw new PublicError(UNACCEPTED_TOKEN, 409);
    unacceptedTokens.delete(tokenPath);
    before = null;
  } else if (stored !== null && (unprovenTokens.get(tokenPath)?.has(stored.stamp) || leftoverToken(tokenPath, stored))) {
    if (folderIsLink(tokenPath) || !removeStoredToken(tokenPath)) throw new PublicError(SIGN_IN_UNAVAILABLE, 503);
    unprovenTokens.delete(tokenPath);
    before = null;
  }
  signInsUnderWay.set(tokenPath, { key, before });
  if (!persistSignInState(tokenPath)) {
    signInsUnderWay.delete(tokenPath);
    throw new PublicError(SIGN_IN_UNAVAILABLE, 503);
  }
}

/** The runtime of the sign-in named by `key`: the profile counts it as running until `exited` settles. */
export function watchAntigravitySignInRuntime(tokenPath: string, key: object, exited: Promise<void>): void {
  const running = signInRuntimes.get(tokenPath) ?? new Map<object, SignInRuntime>();
  signInRuntimes.set(tokenPath, running);
  const entry: SignInRuntime = {
    letGo: false,
    stopped: exited.then(() => {
      running.delete(key);
      if (!running.size && signInRuntimes.get(tokenPath) === running) signInRuntimes.delete(tokenPath);
      if (entry.letGo) setAsideSignIn(tokenPath, key);
    }),
  };
  running.set(key, entry);
}

/** The sign-in named by `key` can no longer be taken: once its runtime has exited, a token it wrote is set aside. */
export function releaseAntigravitySignIn(tokenPath: string, key: object): void {
  const running = signInRuntimes.get(tokenPath)?.get(key);
  if (running) running.letGo = true;
  else setAsideSignIn(tokenPath, key);
}

/** The browser session that started a sign-in accepted the runtime's success. Without a usable token file it counts for
 * `owner`, the provider instance that ran it, on `runtime`, the one that signed in; a sign-in that stored one is read
 * from that token, as before, and ends `owner`'s earlier confirmation so a later removed token reads as signed out.
 * Security: one that left in place a token written by a sign-in nobody took confirms nothing, so the account reads
 * signed out until a sign-in stores its own; given `key`, neither does a sign-in that is not the one holding the profile. */
export function confirmAntigravitySignIn(tokenPath: string, owner: object, runtime: AntigravityRuntime, key?: object): void {
  loadSignInState(tokenPath);
  const held = signInsUnderWay.get(tokenPath);
  if (key !== undefined && held?.key !== key) return;
  const earlier = { accepted: acceptedTokens.get(tokenPath) ?? null, refused: refusedTokens.get(tokenPath), unaccepted: unacceptedTokens.get(tokenPath), confirmed: confirmedSignIns.get(tokenPath), grant: acceptedGrants.get(tokenPath), signedOut: signedOutAccounts.has(tokenPath) };
  refusedTokens.delete(tokenPath);
  signInsUnderWay.delete(tokenPath);
  signedOutAccounts.delete(tokenPath);
  nextSignInGeneration(tokenPath);
  const token = tokenSnapshot(tokenPath);
  const setAside = token !== null && [unacceptedTokens, unprovenTokens].some((stamps) => stamps.get(tokenPath)?.has(token.stamp));
  if (!setAside) {
    unacceptedTokens.delete(tokenPath);
    acceptedTokens.set(tokenPath, token?.usable ? token.stamp : null);
  }
  if (setAside || token?.usable) {
    if (confirmedSignIns.get(tokenPath)?.owner === owner) confirmedSignIns.delete(tokenPath);
  } else confirmedSignIns.set(tokenPath, { owner, runtime: antigravityRuntimeIdentity(runtime) });
  if (token?.usable && !setAside) acceptedGrants.set(tokenPath, { stamp: token.stamp, grant: token.grant });
  const wasRefused = !setAside && refusedSince.delete(tokenPath);
  if (persistSignInState(tokenPath)) {
    clearSignInScratch(tokenPath);
    uncertainAccounts.delete(tokenPath);
    pendingTransitions.delete(tokenPath);
    return;
  }
  // Security: a sign-in that cannot be stored does not happen. What was refused stays refused, a token it wrote is set
  // aside, and a restart finds the earlier stored state.
  for (const [memory, value] of [[refusedTokens, earlier.refused], [unacceptedTokens, earlier.unaccepted]] as const) {
    if (value) memory.set(tokenPath, value);
    else memory.delete(tokenPath);
  }
  if (wasRefused) refusedSince.add(tokenPath);
  acceptedTokens.set(tokenPath, earlier.accepted);
  if (earlier.signedOut) signedOutAccounts.add(tokenPath);
  if (earlier.grant) acceptedGrants.set(tokenPath, earlier.grant);
  else acceptedGrants.delete(tokenPath);
  if (earlier.confirmed) confirmedSignIns.set(tokenPath, earlier.confirmed);
  else confirmedSignIns.delete(tokenPath);
  const stamp = currentTokenStamp(tokenPath);
  if (stamp !== null && stamp !== held?.before) addStamp(unacceptedTokens, tokenPath, stamp);
  persistSignInState(tokenPath);
  throw new PublicError(SIGN_IN_NOT_SAVED, 503);
}

/** Drops the confirmation, only `owner`'s when given: a provider instance that replaced it may hold its own by now. */
export function forgetAntigravitySignIn(tokenPath: string, owner?: object): boolean {
  loadSignInState(tokenPath);
  const confirmed = confirmedSignIns.get(tokenPath);
  if (owner !== undefined) {
    // The instance goes away, as at a restart: the confirmation stays for the next instance of this account.
    if (confirmed?.owner === owner) confirmed.owner = STORED_OWNER;
    return true;
  }
  const hadConfirmation = confirmedSignIns.delete(tokenPath);
  acceptedTokens.set(tokenPath, null);
  nextSignInGeneration(tokenPath);
  return hadConfirmation ? commitTransition(tokenPath, { stamp: null, revoke: true }) : persistSignInState(tokenPath);
}

/** Signs the account out through the durable steps of `commitTransition`. False when the new state is not stored yet; the
 * account reads signed out anyway and the steps are retried. */
export function signOutAntigravity(tokenPath: string): boolean {
  loadSignInState(tokenPath);
  const hadConfirmation = confirmedSignIns.delete(tokenPath);
  acceptedTokens.set(tokenPath, null);
  signedOutAccounts.add(tokenPath);
  nextSignInGeneration(tokenPath);
  return commitTransition(tokenPath, { stamp: "any", revoke: hadConfirmation });
}

export class AntigravitySignOutNotSaved extends PublicError {
  constructor() {
    super(SIGN_OUT_NOT_SAVED, 503);
  }
}

/** A provider instance starts for the account. A confirmation stored by an earlier run, or by an instance that went
 * away, is its own; one held by an instance that is still running is not carried over. */
export function adoptAntigravitySignIn(tokenPath: string, owner: object): void {
  loadSignInState(tokenPath);
  const confirmed = confirmedSignIns.get(tokenPath);
  if (confirmed?.owner === STORED_OWNER) confirmed.owner = owner;
  else if (confirmed) forgetAntigravitySignIn(tokenPath);
}

/** The stored token is one set aside from a sign-in nobody took. No new sign-in starts over it; a sign-out removes it. */
export function antigravityStoresUnacceptedToken(tokenPath: string): boolean {
  loadSignInState(tokenPath);
  const stamp = currentTokenStamp(tokenPath);
  return stamp !== null && unacceptedTokens.get(tokenPath)?.has(stamp) === true;
}

/** `runtime` is the one the account would run on now: a sign-in confirmed without a token counts on that runtime only,
 * and on any other the token file decides, as before. */
export async function antigravityProfileAuthenticated(profile: { tokenPath: string }, runtime?: Pick<AntigravityRuntime, "executablePath" | "harnessPath" | "version">): Promise<boolean> {
  // Security: nothing here awaits, so the token, its refusals and the sign-ins under way are read as one state.
  const { tokenPath } = profile;
  loadSignInState(tokenPath);
  if (accountHeld(tokenPath)) return false;
  const confirmed = confirmedSignIns.get(tokenPath);
  if (confirmed && runtime && confirmed.runtime === antigravityRuntimeIdentity(runtime)) return true;
  // The CLI owns its login. A local token cannot grant access to the host account.
  if (runtime?.harnessPath === null) return false;
  const token = tokenSnapshot(tokenPath);
  if (!token?.usable || refusedTokens.get(tokenPath)?.has(token.stamp) || unacceptedTokens.get(tokenPath)?.has(token.stamp)) return false;
  acceptRefreshedToken(tokenPath);
  // Security: while a model lookup runs, a refresh counts without being stored, so a refusal of that lookup still wins.
  if (accountsWithState.has(tokenPath) && acceptedTokens.get(tokenPath) !== token.stamp && !refreshOfAccepted(tokenPath, token)) return false;
  const held = signInsUnderWay.get(tokenPath);
  return !held || held.before === token.stamp;
}
